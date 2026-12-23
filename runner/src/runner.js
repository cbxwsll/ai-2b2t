// Runner orchestrator: config/catalog, WebSocket hub client, state snapshots,
// RPC dispatch and graceful shutdown.
import os from 'node:os';
import {
  RUNNER_VERSION,
  loadSecretsAccounts,
  requireTargetAccount,
} from './config.js';
import { AccountManager } from './manager.js';
import { HubClient } from './hub-client.js';
import { JobTable } from './jobs.js';
import { RunnerOps } from './ops.js';
import { RpcRouter } from './rpc.js';
import { Policy } from './policy.js';
import { computeSlots, isActivePhase } from './scheduler.js';
import { RpcError, errorToWire, fail, isCancelled } from './errors.js';
import {
  nowIso,
  stableStringify,
  truncate,
  errorText,
  Redactor,
  createLogger,
  sleep,
} from './util.js';

export class Runner {
  constructor({ config, logger }) {
    this.config = config;
    this.logger = logger;
    this.redactor = logger?.redactor || new Redactor([config.runnerToken]);
    this.redactor.add(config.runnerToken);
    this.hostname = os.hostname();
    this.version = RUNNER_VERSION;
    this.startedAt = null;
    this.lastStateHash = null;
    this.lastStateSentAt = 0;
    this.lastAccountsFetchAt = 0;
    this.shuttingDown = false;
    this.replaced = false;
    this.timers = [];
    this.pendingStatePush = null;

    this.jobs = new JobTable({
      maxFinished: 12,
      onChange: () => this.pushState(),
    });
    this.manager = new AccountManager({
      config,
      logger,
      redactor: this.redactor,
      catalog: config.accounts || [],
    });
    this.ops = new RunnerOps({
      runner: this,
      manager: this.manager,
      config,
      logger,
      jobs: this.jobs,
    });
    this.hub = new HubClient({ config, logger });
    this.router = new RpcRouter(this);
    this.policy = new Policy({ runner: this, manager: this.manager, config, logger });
    this.manager.policy = this.policy;

    this.wire();
  }

  wire() {
    const manager = this.manager;
    const hub = this.hub;

    manager.on('change', () => this.pushState());
    manager.on('phase', ({ accountId, phase }) => {
      // A long account job is only valid while the account is in main.
      if (phase !== 'main') this.jobs.cancelAccount(accountId, 'account_left_main');
      this.pushState();
    });
    manager.on('stopping', ({ accountId, reason }) => {
      this.jobs.cancelAccount(accountId, reason || 'account_stopped');
    });
    manager.on('event', (ev) => {
      hub.sendEvent(ev);
    });

    hub.on('open', ({ url, connectedAt }) => {
      this.logger.info(`hub connected via ${url}; sending hello + state`);
      hub.sendHello(this.runnerInfo());
      this.pushState({ force: true });
      this.refreshAccounts({ force: true }).catch(() => {});
    });
    hub.on('request', (msg) => {
      this.handleRequest(msg).catch((err) => this.logger.error('request handler failed:', errorText(err)));
    });
    hub.on('close', ({ code, reason }) => {
      this.logger.warn(`hub connection closed (${code}${reason ? ` ${reason}` : ''}); will reconnect`);
    });
    hub.on('replaced', () => {
      this.handleReplaced().catch((err) => this.logger.error('replaced handler failed:', errorText(err)));
    });
  }

  runnerInfo() {
    return { name: this.config.name, hostname: this.hostname, version: this.version };
  }

  // ---------------------------------------------------------------- startup

  async start() {
    this.startedAt = nowIso();
    this.logger.info(
      `ai2b2t runner v${this.version} starting: name=${this.config.name} host=${this.hostname} hub=${this.config.hubUrl} dataDir=${this.config.dataDir} mccExe=${this.config.mccExe}`
    );
    this.logger.info(`WS endpoints: ${this.hub.wsCandidates.join(' , ')}`);
    this.logger.info(`limits: maxLogin=${this.config.limits.maxLogin} maxMain=${this.config.limits.maxMain}`);

    // Bootstrap the account catalog before connecting: config accounts, then
    // the local secrets file (read-only fallback until the hub responds).
    if (!this.manager.catalog.length) {
      const fallback = await loadSecretsAccounts(this.config);
      if (fallback.length) {
        this.manager.setCatalog(fallback);
        this.logger.info(`bootstrap accounts from secrets: ${fallback.map((a) => a.id).join(', ')}`);
      }
    }

    await this.manager.sweepStale();
    this.manager.start();
    this.policy.start();

    this.timers.push(setInterval(() => this.pushState(), 500));
    this.timers.push(
      setInterval(() => {
        this.refreshAccounts().catch((err) => this.logger.warn('accounts refresh failed:', errorText(err)));
      }, 5000)
    );
    for (const t of this.timers) t.unref?.();

    this.hub.start();
    this.logger.info('runner ready; no accounts are started automatically (only an RPC start does that)');
  }

  // ---------------------------------------------------------------- accounts

  async refreshAccounts({ force = false } = {}) {
    const now = Date.now();
    if (!force && this.lastAccountsFetchAt && now - this.lastAccountsFetchAt < this.config.accountsRefreshMs) {
      return false;
    }
    try {
      const res = await this.hub.fetchAccounts();
      this.lastAccountsFetchAt = Date.now();
      this.manager.setCatalog(res.accounts);
      this.manager.setMemory(res.memory || {});
      this.logger.info(
        `accounts refreshed from ${res.base}: ${
          res.accounts.map((a) => `${a.id}${a.enabled === false ? '(disabled)' : ''}`).join(', ') || 'none'
        }`
      );
      this.pushState();
      return true;
    } catch (err) {
      this.lastAccountsFetchAt = Date.now();
      this.logger.warn(`accounts refresh failed: ${truncate(errorText(err), 300)}`);
      if (!this.manager.catalog.length) {
        const fallback = await loadSecretsAccounts(this.config);
        if (fallback.length) {
          this.manager.setCatalog(fallback);
          this.logger.info(`using ${fallback.length} fallback accounts from local secrets file`);
          this.pushState();
        }
      }
      return false;
    }
  }

  resolveAccountOptional(accountId) {
    if (accountId !== undefined && accountId !== null && String(accountId).trim() !== '') {
      const t = String(accountId).trim();
      const direct = this.manager.getRecord(t);
      if (direct) return direct;
      try {
        const acc = requireTargetAccount(this.manager.catalog, t);
        return this.manager.getRecord(acc.id);
      } catch {
        return null;
      }
    }
    const id = this.activeAccountId();
    return id ? this.manager.getRecord(id) : null;
  }

  resolveAccountForRpc(accountId) {
    if (accountId !== undefined && accountId !== null && String(accountId).trim() !== '') {
      const rec = this.resolveAccountOptional(accountId);
      if (!rec) {
        throw fail(
          'account_not_found',
          `Unknown account "${accountId}".`,
          `Known accounts: ${this.manager.catalog.map((a) => `${a.id}(${a.role})`).join(', ') || 'none'}`
        );
      }
      return rec;
    }
    const id = this.activeAccountId();
    if (!id) {
      throw fail(
        'account_not_running',
        'No account is running.',
        'Call start first (default target primary); status/observe show phases.'
      );
    }
    return this.manager.getRecord(id);
  }

  activeAccountId(accounts) {
    const list = accounts || this.manager.snapshotAccounts();
    const main = list.find((a) => a.phase === 'main');
    if (main) return main.id;
    const queue = list.find((a) => a.phase === 'queue');
    if (queue) return queue.id;
    const active = list.find((a) => isActivePhase(a.phase));
    if (active) return active.id;
    const desired = this.manager.desired[0]?.accountId;
    return desired || null;
  }

  // ---------------------------------------------------------------- state

  snapshot() {
    const accounts = this.manager.snapshotAccounts();
    return {
      online: this.hub.isOpen,
      runner: {
        ...this.runnerInfo(),
        startedAt: this.startedAt,
        connectedAt: this.hub.connectedAt || null,
      },
      updatedAt: nowIso(),
      desired: this.manager.getDesired(),
      accounts,
      slots: computeSlots(accounts, this.config.limits),
      activeAccountId: this.activeAccountId(accounts),
      jobs: this.jobs.list(),
      limits: { maxLogin: this.config.limits.maxLogin, maxMain: this.config.limits.maxMain },
    };
  }

  pushState({ force = false } = {}) {
    if (!this.hub.isOpen) return false;
    const snap = this.snapshot();
    const { updatedAt, ...rest } = snap;
    const hash = stableStringify(rest);
    const now = Date.now();
    if (!force && hash === this.lastStateHash && now - this.lastStateSentAt < this.config.stateIntervalMs) {
      return false;
    }
    const sent = this.hub.sendState(snap);
    if (sent) {
      this.lastStateHash = hash;
      this.lastStateSentAt = now;
    }
    return sent;
  }

  // ---------------------------------------------------------------- requests

  async handleRequest(msg) {
    const id = msg && msg.id;
    const method = msg && msg.method;
    if (typeof id !== 'string' || !id) {
      this.logger.warn('hub request without a string id; ignored');
      return;
    }
    const t0 = Date.now();
    try {
      this.logger.debug(`rpc <- ${method} id=${id}`);
      const result = await this.router.dispatch(method, msg.params || {});
      const sent = this.hub.sendResponse(id, true, result);
      this.logger.info(`rpc <- ${method} id=${id} ok ${Date.now() - t0}ms${sent ? '' : ' (WS closed before response)'}`);
    } catch (err) {
      const wire = errorToWire(err);
      const expected = err instanceof RpcError || isCancelled(err);
      const line = `rpc <- ${method} id=${id} error ${wire.code}: ${truncate(wire.message, 260)} (${Date.now() - t0}ms)`;
      if (expected) this.logger.warn(line);
      else this.logger.error(line, errorText(err));
      this.hub.sendResponse(id, false, wire);
    }
  }

  // ---------------------------------------------------------------- shutdown

  async handleReplaced() {
    this.replaced = true;
    this.logger.error(
      'another runner connected with the same token and replaced this one; stopping this instance to avoid duplicate bots'
    );
    try {
      this.jobs.cancelAll('runner_replaced');
      await this.manager.shutdown();
    } catch (err) {
      this.logger.error('error stopping accounts after replacement:', errorText(err));
    }
    await this.hub.stop();
    if (this.config.exitOnReplaced !== false) {
      await sleep(200);
      process.exit(0);
    }
  }

  async shutdown(reason = 'shutdown') {
    if (this.shuttingDown) return;
    this.shuttingDown = true;
    this.logger.info(`runner shutting down (${reason})`);
    this.policy?.stop();
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
    try {
      this.jobs.cancelAll(reason);
    } catch {
      // ignore
    }
    try {
      await this.manager.shutdown();
    } catch (err) {
      this.logger.error('error stopping accounts:', errorText(err));
    }
    try {
      await this.hub.stop();
    } catch {
      // ignore
    }
    try {
      await this.jobs.waitAll(2000);
    } catch {
      // ignore
    }
    this.logger.info('runner stopped');
    try {
      await this.logger.close?.();
    } catch {
      // ignore
    }
  }
}

export { createLogger };
