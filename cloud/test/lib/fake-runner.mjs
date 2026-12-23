// Fake runner used by the hub tests and for manual end-to-end probing.
// Uses the `ws` client package (available in cloud/node_modules).
//
// Built-in RPC behaviors:
//   ping   -> {pong:true,time,runner}
//   status -> current fake RunnerState
//   echo   -> {runner, method, params}
//   slow   -> waits params.delayMs (default 1500) then {sleptMs, tag, method}
//   fail   -> {type:"response", ok:false, error:{code,message}}
//   hang   -> never answers (for pending tests)
//   other  -> {runner, received: method, params}
// Custom handlers can be supplied via `handlers: { method: (params, request, runner) => void }`.

import WebSocket from 'ws';

export class FakeRunner {
  constructor({
    url,
    token,
    name = 'fake-runner',
    hostname = 'fake-host',
    version = '0.0.0-test',
    tokenMode = 'query', // 'query' | 'header' | 'none'
    heartbeatMs = 0,
    autoHello = true,
    autoState = true,
    state: stateOverride,
    handlers = {},
    onRequest = null,
    onResponse = null,
  } = {}) {
    this.url = url;
    this.token = token;
    this.name = name;
    this.hostname = hostname;
    this.version = version;
    this.tokenMode = tokenMode;
    this.heartbeatMs = heartbeatMs;
    this.autoHello = autoHello;
    this.autoState = autoState;
    this.handlers = handlers;
    this.onRequest = onRequest;
    this.onResponse = onResponse;
    this.ws = null;
    this.opened = false;
    this.replaced = false;
    this.closed = null;
    this.lastError = null;
    this.requests = [];
    this.responses = [];
    this._timers = new Set();
    this._closedResolve = null;
    this.closedPromise = new Promise((resolve) => {
      this._closedResolve = resolve;
    });
    const now = new Date().toISOString();
    this.state = stateOverride || {
      online: true,
      runner: { name, hostname, version, startedAt: now },
      updatedAt: now,
      desired: [{ accountId: 'primary', target: 'primary' }],
      accounts: [
        {
          id: 'primary',
          name: 'fake-primary',
          role: 'primary',
          phase: 'main',
          running: true,
          pid: 12345,
          since: now,
          server: 'main',
          queuePosition: null,
          position: { x: 0.5, y: 64, z: 0.5, dimension: 'minecraft:overworld' },
          health: 20,
          food: 20,
          mcpPort: 34100,
          lastError: null,
          registered: true,
          jobId: null,
        },
      ],
      slots: { login: 0, queue: 0, main: 1, maxLogin: 1, maxMain: 2 },
      activeAccountId: 'primary',
      jobs: [],
      limits: { maxLogin: 1, maxMain: 2 },
    };
  }

  // Do not leak the token in logs/errors.
  get safeUrl() {
    try {
      const u = new URL(this.url);
      return `${u.protocol}//${u.host}${u.pathname}`;
    } catch {
      return this.url;
    }
  }

  _connectUrl() {
    const u = new URL(this.url);
    if (this.tokenMode === 'query') u.searchParams.set('token', this.token ?? '');
    return u;
  }

  connect() {
    return new Promise((resolve, reject) => {
      const u = this._connectUrl();
      const options = { handshakeTimeout: 8000 };
      if (this.tokenMode === 'header') options.headers = { Authorization: `Bearer ${this.token ?? ''}` };
      const ws = new WebSocket(u, options);
      this.ws = ws;
      let settled = false;
      ws.on('open', () => {
        settled = true;
        this.opened = true;
        if (this.autoHello) this.sendHello();
        if (this.autoState) this.sendState();
        if (this.heartbeatMs > 0) {
          this.heartbeat = setInterval(() => this.sendState(), this.heartbeatMs);
          this.heartbeat.unref?.();
        }
        resolve(this);
      });
      ws.on('message', (data) => {
        try {
          this._onMessage(data);
        } catch {
          /* ignore malformed hub messages in the fake */
        }
      });
      ws.on('close', (code, reason) => {
        this.opened = false;
        if (this.heartbeat) {
          clearInterval(this.heartbeat);
          this.heartbeat = null;
        }
        for (const timer of this._timers) clearTimeout(timer);
        this._timers.clear();
        this.closed = { code, reason: reason ? reason.toString() : '' };
        this._closedResolve?.(this.closed);
        if (!settled) {
          settled = true;
          reject(new Error(`websocket closed before open (code ${code})`));
        }
      });
      ws.on('error', (err) => {
        this.lastError = err;
        if (!settled) {
          settled = true;
          reject(new Error(`websocket error: ${err.message}`));
        }
      });
    });
  }

  _send(obj) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
    try {
      this.ws.send(JSON.stringify(obj));
      return true;
    } catch {
      return false;
    }
  }

  sendHello() {
    return this._send({
      type: 'hello',
      runner: { name: this.name, hostname: this.hostname, version: this.version, startedAt: this.state.runner.startedAt },
    });
  }

  sendState(patch) {
    if (patch) Object.assign(this.state, patch);
    this.state.updatedAt = new Date().toISOString();
    this.state.runner = { ...this.state.runner, name: this.name, hostname: this.hostname, version: this.version };
    return this._send({ type: 'state', state: this.state });
  }

  sendEvent(event) {
    return this._send({ type: 'event', event });
  }

  respond(id, result) {
    this.responses.push({ id, ok: true, result });
    this.onResponse?.({ id, ok: true, result });
    return this._send({ type: 'response', id, ok: true, result });
  }

  respondError(id, error) {
    this.responses.push({ id, ok: false, error });
    this.onResponse?.({ id, ok: false, error });
    return this._send({ type: 'response', id, ok: false, error });
  }

  _onMessage(data) {
    let msg;
    try {
      msg = JSON.parse(data.toString('utf8'));
    } catch {
      return;
    }
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'replaced') {
      this.replaced = true;
      return;
    }
    if (msg.type !== 'request') return;
    this.requests.push(msg);
    this.onRequest?.(msg);
    this._handleRequest(msg);
  }

  _handleRequest(msg) {
    const { id, method } = msg;
    const params = msg.params && typeof msg.params === 'object' ? msg.params : {};
    const custom = this.handlers[method];
    if (typeof custom === 'function') {
      custom(params, msg, this);
      return;
    }
    switch (method) {
      case 'ping':
        this.respond(id, { pong: true, time: new Date().toISOString(), runner: this.name });
        break;
      case 'status':
        this.respond(id, this.state);
        break;
      case 'echo':
        this.respond(id, { runner: this.name, method, params });
        break;
      case 'slow': {
        const delay = Math.min(Math.max(Number(params.delayMs) || 1500, 0), 30000);
        const timer = setTimeout(() => {
          this._timers.delete(timer);
          this.respond(id, { sleptMs: delay, tag: params.tag ?? null, method, runner: this.name });
        }, delay);
        timer.unref?.();
        this._timers.add(timer);
        break;
      }
      case 'fail':
        this.respondError(id, {
          code: typeof params.code === 'string' ? params.code : 'test_failure',
          message: typeof params.message === 'string' ? params.message : 'forced failure',
        });
        break;
      case 'hang':
        break; // intentionally never respond
      default:
        this.respond(id, { runner: this.name, received: method, params });
    }
  }

  /** Close gracefully and wait for the socket to close. */
  async close(code = 1000, reason = 'bye', timeoutMs = 5000) {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      try {
        this.ws.close(code, reason);
      } catch {
        /* ignore */
      }
    }
    if (this.closed) return this.closed;
    return Promise.race([
      this.closedPromise,
      new Promise((_, reject) => {
        const timer = setTimeout(() => reject(new Error('timed out waiting for fake runner close')), timeoutMs);
        timer.unref?.();
      }),
    ]);
  }

  /** Drop the TCP connection immediately (simulates a crash / network loss). */
  terminate() {
    try {
      this.ws?.terminate();
    } catch {
      /* ignore */
    }
  }
}
