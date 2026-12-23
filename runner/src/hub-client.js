// Cloud hub client: REST account refresh + WebSocket relay connection with
// reconnect/backoff and endpoint fallbacks.
import { EventEmitter } from 'node:events';
import { buildHubCandidates, buildWsCandidates, withRunnerToken } from './config.js';
import { nowIso, sleep, truncate, errorText } from './util.js';

export function sanitizeUrl(url) {
  try {
    const u = new URL(url);
    if (u.searchParams.has('token')) u.searchParams.set('token', '***');
    return u.toString();
  } catch {
    return String(url);
  }
}

export class HubClient extends EventEmitter {
  constructor({ config, logger }) {
    super();
    this.config = config;
    this.logger = logger;
    this.token = config.runnerToken;
    this.hubCandidates = buildHubCandidates(config);
    this.wsCandidates = buildWsCandidates(config);
    this.candidateIndex = 0;
    this.ws = null;
    this.opened = false;
    this.stopped = false;
    this.startedAt = null;
    this.connectedAt = null;
    this.lastAttemptAt = null;
    this.reconnectTimer = null;
    this.connectTimer = null;
    this.attempts = 0;
    this.replacedAt = null;
    this.lastError = null;
    this.wsRetry = { initialMs: 1000, maxMs: 30000, ...(config.wsRetry || {}) };
    this.connectTimeoutMs = Number(config.wsConnectTimeoutMs) || 15000;
    this.currentCandidate = null;
  }

  get isOpen() {
    return !!this.ws && this.ws.readyState === 1 && this.opened;
  }

  get online() {
    return this.isOpen;
  }

  // ------------------------------------------------------------------ REST

  async fetchAccounts() {
    const errors = [];
    for (const base of this.hubCandidates) {
      try {
        const url = `${base.replace(/\/+$/, '')}/api/runner/config`;
        const res = await fetch(url, {
          method: 'GET',
          headers: { Authorization: `Bearer ${this.token}`, Accept: 'application/json' },
          signal: AbortSignal.timeout(15000),
        });
        if (!res.ok) {
          const text = await res.text().catch(() => '');
          errors.push(`${base}: HTTP ${res.status} ${truncate(text, 120)}`);
          continue;
        }
        const data = await res.json();
        if (!data || data.ok !== true || !Array.isArray(data.accounts)) {
          errors.push(`${base}: unexpected response ${truncate(JSON.stringify(data), 160)}`);
          continue;
        }
        this.lastAccountsBase = base;
        return { accounts: data.accounts, memory: data.memory && typeof data.memory === 'object' ? data.memory : {}, hub: data.hub || null, base };
      } catch (err) {
        errors.push(`${base}: ${errorText(err)}`);
      }
    }
    throw new Error(`runner config fetch failed: ${errors.join(' | ')}`);
  }

  async fetchHealth(baseOverride) {
    const bases = baseOverride ? [baseOverride] : this.hubCandidates;
    for (const base of bases) {
      try {
        const res = await fetch(`${base.replace(/\/+$/, '')}/api/health`, { signal: AbortSignal.timeout(8000) });
        if (res.ok) return await res.json();
      } catch {
        // try next
      }
    }
    return null;
  }

  // -------------------------------------------------------------- WebSocket

  start() {
    if (this.startedAt) return;
    this.stopped = false;
    this.startedAt = nowIso();
    this.connectLoop().catch((err) => this.logger.error('WS connect loop failed:', errorText(err)));
  }

  async stop() {
    this.stopped = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.connectTimer) {
      clearTimeout(this.connectTimer);
      this.connectTimer = null;
    }
    const ws = this.ws;
    this.ws = null;
    this.opened = false;
    if (ws) {
      try {
        ws.close(1000, 'runner shutdown');
      } catch {
        // ignore
      }
    }
    await sleep(50);
  }

  scheduleReconnect(delayMs) {
    if (this.stopped) return;
    if (this.reconnectTimer) return;
    const delay = Math.max(0, delayMs);
    this.logger.info(`hub: reconnecting in ${Math.round(delay / 1000)}s`);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.stopped) {
        this.connectLoop().catch((err) => this.logger.error('WS connect loop failed:', errorText(err)));
      }
    }, delay);
  }

  nextBackoff() {
    const { initialMs, maxMs } = this.wsRetry;
    const n = Math.min(10, this.attempts);
    this.attempts++;
    return Math.min(maxMs, initialMs * 2 ** n);
  }

  async connectLoop() {
    if (this.stopped) return;
    while (!this.stopped) {
      if (this.isOpen) return;
      const url = this.wsCandidates[this.candidateIndex % this.wsCandidates.length];
      this.lastAttemptAt = nowIso();
      this.currentCandidate = url;
      this.logger.info(`hub: connecting WS ${sanitizeUrl(url)}`);
      const result = await this.tryConnect(url);
      if (result === 'open') return;
      if (result === 'replaced') return; // replacement handler schedules the next attempt
      // Advance candidate; if we wrapped, back off.
      const before = this.candidateIndex;
      this.candidateIndex = (this.candidateIndex + 1) % this.wsCandidates.length;
      if (this.candidateIndex <= before && this.candidateIndex === 0) {
        const delay = this.nextBackoff();
        this.logger.warn(`hub: all WS endpoints failed (${truncate(this.lastError, 160)}); backing off ${Math.round(delay / 1000)}s`);
        this.scheduleReconnect(delay);
        return;
      }
    }
  }

  tryConnect(url) {
    return new Promise((resolve) => {
      let settled = false;
      let ws;
      const finish = (result) => {
        if (settled) return;
        settled = true;
        if (this.connectTimer) {
          clearTimeout(this.connectTimer);
          this.connectTimer = null;
        }
        resolve(result);
      };
      try {
        ws = new WebSocket(withRunnerToken(url, this.token));
      } catch (err) {
        this.lastError = `invalid WS URL ${sanitizeUrl(url)}: ${errorText(err)}`;
        this.logger.warn(`hub: ${this.lastError}`);
        finish('failed');
        return;
      }
      this.connectTimer = setTimeout(() => {
        if (ws && ws.readyState !== 1) {
          this.lastError = 'connect timeout';
          this.logger.warn(`hub: WS connect timeout for ${sanitizeUrl(url)}`);
          try {
            ws.close();
          } catch {
            // ignore
          }
          finish('failed');
        }
      }, this.connectTimeoutMs);

      ws.addEventListener('open', () => {
        if (settled && !this.stopped) {
          // A late open after we already moved on; drop it to avoid two sockets.
          try {
            ws.close();
          } catch {
            // ignore
          }
          return;
        }
        if (this.stopped) {
          try {
            ws.close();
          } catch {
            // ignore
          }
          finish('failed');
          return;
        }
        this.ws = ws;
        this.opened = true;
        this.connectedAt = nowIso();
        this.attempts = 0;
        this.lastError = null;
        this.logger.info(`hub: WS connected via ${sanitizeUrl(url)}`);
        this.emit('open', { url: sanitizeUrl(url), connectedAt: this.connectedAt });
        finish('open');
      });

      ws.addEventListener('message', (ev) => {
        if (this.ws !== ws) return;
        let msg;
        try {
          msg = JSON.parse(typeof ev.data === 'string' ? ev.data : String(ev.data));
        } catch {
          this.logger.warn('hub: received non-JSON WS message');
          return;
        }
        if (!msg || typeof msg !== 'object') return;
        if (msg.type === 'replaced') {
          this.logger.warn('hub: this runner connection was replaced by a newer connection');
          this.replacedAt = nowIso();
          ws.__ai2b2tReplaced = true;
          this.ws = null;
          this.opened = false;
          try {
            ws.close(4001, 'replaced');
          } catch {
            // ignore
          }
          this.emit('replaced', msg);
          // Another runner is connected. Back off before trying again so two
          // runners do not fight over the single slot.
          this.scheduleReconnect(Number(this.config.replacedReconnectMs) || 30000);
          return;
        }
        if (msg.type === 'request') {
          this.emit('request', msg);
          return;
        }
        if (msg.type === 'hello' || msg.type === 'state' || msg.type === 'ping') {
          this.emit('message', msg);
          return;
        }
        this.emit('message', msg);
      });

      ws.addEventListener('error', () => {
        // Details are usually only available via the close event.
        this.lastError = 'websocket error';
      });

      ws.addEventListener('close', (ev) => {
        if (this.ws === ws) {
          this.ws = null;
          this.opened = false;
        }
        const wasReplaced = !!ws.__ai2b2tReplaced;
        if (settled) {
          // Already connected earlier: this is a disconnect after a live session.
          if (this.ws === null && !this.stopped && !wasReplaced) {
            this.connectedAt = null;
            this.lastError = `closed (${ev.code}${ev.reason ? `: ${ev.reason}` : ''})`;
            this.logger.warn(`hub: WS closed (${ev.code}${ev.reason ? ` ${ev.reason}` : ''})`);
            this.emit('close', { code: ev.code, reason: ev.reason });
            const delay = this.nextBackoff();
            this.scheduleReconnect(delay);
          }
          return;
        }
        if (!wasReplaced) {
          this.lastError = `close ${ev.code}${ev.reason ? ` ${ev.reason}` : ''}`;
        }
        finish(wasReplaced ? 'replaced' : 'failed');
      });
    });
  }

  send(obj) {
    const ws = this.ws;
    if (!ws || ws.readyState !== 1 || !this.opened) return false;
    try {
      ws.send(JSON.stringify(obj));
      return true;
    } catch (err) {
      this.logger.warn('hub: WS send failed:', errorText(err));
      return false;
    }
  }

  sendHello(runner) {
    return this.send({ type: 'hello', runner });
  }

  sendState(state) {
    return this.send({ type: 'state', state });
  }

  sendResponse(id, ok, payload) {
    if (ok) return this.send({ type: 'response', id, ok: true, result: payload === undefined ? null : payload });
    return this.send({ type: 'response', id, ok: false, error: payload || { code: 'internal_error', message: 'unknown error' } });
  }

  sendEvent(event) {
    return this.send({ type: 'event', event });
  }
}
