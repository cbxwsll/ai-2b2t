// RPC method handlers (start/stop/status/observe/action/batch/macro/ping).
// Long account operations run as jobs with an AbortSignal; the runner answers
// the original request when the work completes (the hub may have already
// returned pending:true + jobId and will match the late response by id).
import { RpcError, fail, isCancelled, errorToWire } from './errors.js';
import { clamp, sleep, nowIso, truncate } from './util.js';
import { isSafeAction, MACRO_NAMES } from './actions.js';
import { isActivePhase } from './scheduler.js';
import { requireTargetAccount } from './config.js';

function combineTargets(params) {
  const out = [];
  if (Array.isArray(params.targets)) for (const t of params.targets) if (t !== undefined && t !== null && String(t).trim() !== '') out.push(String(t).trim());
  if (params.target !== undefined && params.target !== null && String(params.target).trim() !== '') out.push(String(params.target).trim());
  return [...new Set(out)];
}

export class RpcRouter {
  constructor(runner) {
    this.runner = runner;
    this.manager = runner.manager;
    this.ops = runner.ops;
    this.jobs = runner.jobs;
    this.logger = runner.logger;
  }

  async dispatch(method, rawParams) {
    const params = rawParams && typeof rawParams === 'object' && !Array.isArray(rawParams) ? rawParams : {};
    const m = String(method || '').trim();
    switch (m) {
      case 'status':
        return this.status();
      case 'ping':
        return this.ping();
      case 'start':
        return this.start(params);
      case 'stop':
        return this.stop(params);
      case 'observe':
        return this.observe(params);
      case 'action':
        return this.action(params);
      case 'macro':
        return this.macro(params);
      case 'batch':
        return this.batch(params);
      default:
        throw fail(
          'unknown_method',
          `Unknown RPC method "${m}".`,
          'Supported methods: status, start, stop, observe, action, batch, macro, ping.'
        );
    }
  }

  status() {
    return this.runner.snapshot();
  }

  ping() {
    return { pong: true, time: nowIso(), name: this.runner.config.name, version: this.runner.config.version };
  }

  // ---------------------------------------------------------------- start/stop

  resolveStartAccounts(targets) {
    const list = targets.length ? targets : ['primary'];
    const out = [];
    for (const t of list) {
      const acc = requireTargetAccount(this.manager.catalog, t);
      if (acc.enabled === false) {
        throw fail(
          'account_disabled',
          `Account ${acc.id} (${acc.name}) is disabled.`,
          'Enable it with ai2b2t_accounts upsert (enabled:true) or start another account.'
        );
      }
      out.push(acc);
    }
    return [...new Map(out.map((a) => [a.id, a])).values()];
  }

  async start(params) {
    // Pick up newly added/updated accounts and passwords without a restart.
    await this.runner.refreshAccounts({ force: true });
    const targets = combineTargets(params);
    const accounts = this.resolveStartAccounts(targets);
    const ids = accounts.map((a) => a.id);
    this.manager.addDesired(ids);
    const rawWait = params.waitMs === undefined || params.waitMs === null ? 45000 : Number(params.waitMs);
    const waitMs = clamp(Number.isFinite(rawWait) ? rawWait : 45000, 0, 180000);
    if (waitMs > 0) await this.waitForStart(ids, waitMs);
    return this.runner.snapshot();
  }

  async waitForStart(ids, waitMs) {
    const deadline = Date.now() + waitMs;
    for (;;) {
      const snap = this.runner.snapshot();
      const byId = new Map(snap.accounts.map((a) => [a.id, a]));
      const targets = ids.map((id) => byId.get(id)).filter(Boolean);
      if (!targets.length) return;
      const desired = new Set(this.manager.desired.map((d) => d.accountId));
      // Stopped while waiting: nothing left to wait for.
      if (!targets.some((t) => desired.has(t.id))) return;
      // Useful state: a target reached queue/main.
      if (targets.some((t) => t.phase === 'queue' || t.phase === 'main')) return;
      const now = Date.now();
      const activePhases = ['launching', 'connecting', 'login', 'register', 'compass', 'queue', 'main'];
      const settled = targets.every((t) => {
        if (activePhases.includes(t.phase)) return false;
        if (t.autoRetry === false) return true; // e.g. bot verification limit
        if (t.phase === 'stopped') return !desired.has(t.id);
        if (t.retryAt) {
          const rt = Date.parse(t.retryAt);
          if (Number.isFinite(rt) && rt > now) return true;
          return false; // retry is due; wait for the scheduler
        }
        // error/disconnected without a retry timestamp: report immediately
        return true;
      });
      if (settled) return;
      if (now >= deadline) return;
      await sleep(Math.min(150, Math.max(20, deadline - now)));
    }
  }

  async stop(params) {
    const targets = combineTargets(params);
    let ids;
    if (!targets.length) {
      const snap = this.runner.snapshot();
      const running = snap.accounts.filter((a) => a.running || isActivePhase(a.phase)).map((a) => a.id);
      ids = [...new Set([...this.manager.desired.map((d) => d.accountId), ...running])];
    } else {
      ids = [...new Set(targets.map((t) => requireTargetAccount(this.manager.catalog, t).id))];
    }
    if (ids.length) await this.manager.stopAccounts(ids, { reason: 'stop' });
    return this.runner.snapshot();
  }

  // ---------------------------------------------------------------- observe

  async observe(params) {
    let rec;
    if (params.accountId !== undefined && params.accountId !== null && String(params.accountId).trim() !== '') {
      rec = this.runner.resolveAccountOptional(params.accountId);
      if (!rec) {
        throw fail(
          'account_not_found',
          `Unknown account "${params.accountId}".`,
          `Known accounts: ${this.manager.catalog.map((a) => a.id).join(', ') || 'none'}`
        );
      }
    } else {
      rec = this.runner.resolveAccountOptional();
    }
    if (!rec || !this.ops.isRunning(rec)) {
      const hint = rec
        ? `Account ${rec.id} is not running (phase ${rec.phase}).${rec.lastError ? ` Last error: ${truncate(rec.lastError, 200)}` : ''} Use start to launch it.`
        : 'No account is running. Use start to launch an account first.';
      return { account: null, hint };
    }
    return this.ops.observe(rec, {
      includeInventory: params.includeInventory,
      includePlayers: params.includePlayers,
      includeEvents: params.includeEvents,
      chatCount: params.chatCount,
      privateMessageCount: params.privateMessageCount,
    });
  }

  // ---------------------------------------------------------------- jobs

  async runJob(accountId, method, name, fn) {
    const existing = this.jobs.runningFor(accountId);
    if (existing) {
      throw fail(
        'account_busy',
        `Account ${accountId} is busy with ${existing.method}${existing.name ? ` ${existing.name}` : ''} (job ${existing.id}).`,
        'Wait for it to finish, poll ai2b2t_job, or cancel it with macro stop / action stop / stop.'
      );
    }
    const job = this.jobs.create({ method, accountId, name });
    this.manager.setJobId(accountId, job.id);
    this.runner.pushState();
    try {
      const result = await fn(job);
      this.jobs.finish(job.id, { ok: true });
      return result;
    } catch (err) {
      this.jobs.finish(job.id, { ok: false, error: errorToWire(err) });
      throw err;
    } finally {
      const rec = this.manager.getRecord(accountId);
      if (rec && rec.jobId === job.id) this.manager.setJobId(accountId, null);
      this.runner.pushState();
    }
  }

  // ---------------------------------------------------------------- action

  async action(params) {
    const action = String(params.action || '').trim();
    if (!action) throw fail('bad_request', 'action is required.');
    const rec = this.runner.resolveAccountForRpc(params.accountId);
    const rest = { ...params };
    delete rest.action;
    delete rest.accountId;
    delete rest.waitMs;
    // Gate before creating a job so gating errors never appear as failed jobs.
    this.ops.checkAction(rec, action);
    if (isSafeAction(action)) {
      return this.ops.action(rec, action, rest, {});
    }
    return this.runJob(rec.id, 'action', action, (job) => this.ops.action(rec, action, rest, { signal: job.signal }));
  }

  // ---------------------------------------------------------------- macro

  async macro(params) {
    const name = String(params.name || '').trim();
    if (!name) throw fail('bad_request', 'macro name is required.');
    if (name === 'stop') {
      const rec = this.runner.resolveAccountOptional(params.accountId);
      if (!rec) return { ok: true, stopped: false, note: 'No account is running.' };
      return this.ops.macro(rec, 'stop', {}, {});
    }
    if (!MACRO_NAMES.includes(name)) {
      throw fail(
        'unknown_macro',
        `Unknown macro "${name}".`,
        `Known macros: ${MACRO_NAMES.join(', ')}.`
      );
    }
    const rec = this.runner.resolveAccountForRpc(params.accountId);
    const macroParams = params.params && typeof params.params === 'object' && !Array.isArray(params.params) ? params.params : {};
    this.ops.checkMacro(rec, name);
    return this.runJob(rec.id, 'macro', name, (job) => this.ops.macro(rec, name, macroParams, { signal: job.signal }));
  }

  // ---------------------------------------------------------------- batch

  async batch(params) {
    const rec = this.runner.resolveAccountForRpc(params.accountId);
    if (!Array.isArray(params.steps) || !params.steps.length) {
      throw fail('bad_request', 'batch.steps must be a non-empty array.');
    }
    this.ops.checkBatch(rec);
    const stopOnError = params.stopOnError !== false;
    const steps = params.steps;
    return this.runJob(rec.id, 'batch', null, (job) =>
      this.ops.batch(rec, steps, { signal: job.signal, stopOnError })
    );
  }
}

// Re-export for convenience in tests.
export { isCancelled, RpcError };
