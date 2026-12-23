// In-memory job table for long-running account RPCs (macros, batches, long
// actions). Each job owns an AbortController so stop/macro-stop/disconnect can
// cancel in-flight MCP calls and macro loops.
import { shortId } from './util.js';

export class JobTable {
  constructor({ maxFinished = 12, onChange = null } = {}) {
    this.maxFinished = maxFinished;
    this.onChange = onChange;
    this.jobs = new Map();
    this.order = [];
    this.runningByAccount = new Map();
  }

  changed() {
    if (this.onChange) {
      try {
        this.onChange();
      } catch {
        // ignore
      }
    }
  }

  create({ method, accountId = null, name = null, label = null } = {}) {
    const id = shortId('job');
    const controller = new AbortController();
    const job = {
      id,
      method,
      accountId,
      name: name || null,
      label: label || null,
      status: 'running',
      startedAt: new Date().toISOString(),
      finishedAt: null,
      error: null,
      controller,
      signal: controller.signal,
      cancelReason: null,
    };
    this.jobs.set(id, job);
    this.order.push(id);
    if (accountId) this.runningByAccount.set(accountId, id);
    this.prune();
    this.changed();
    return job;
  }

  finish(id, { ok = true, error = null } = {}) {
    const job = this.jobs.get(id);
    if (!job) return null;
    if (job.status !== 'running') return job;
    job.status = ok ? 'done' : 'failed';
    job.finishedAt = new Date().toISOString();
    job.error = error || null;
    if (job.accountId && this.runningByAccount.get(job.accountId) === id) {
      this.runningByAccount.delete(job.accountId);
    }
    this.prune();
    this.changed();
    return job;
  }

  get(id) {
    return this.jobs.get(id) || null;
  }

  runningFor(accountId) {
    const id = this.runningByAccount.get(accountId);
    if (!id) return null;
    const job = this.jobs.get(id);
    return job && job.status === 'running' ? job : null;
  }

  /** Cancel the running job for an account (if any). */
  cancelAccount(accountId, reason = 'cancelled', { exceptId = null } = {}) {
    const id = this.runningByAccount.get(accountId);
    if (!id || id === exceptId) return [];
    const job = this.jobs.get(id);
    if (!job || job.status !== 'running') return [];
    job.cancelReason = reason;
    try {
      job.controller.abort(new Error(reason));
    } catch {
      // ignore
    }
    return [job];
  }

  cancelAll(reason = 'cancelled') {
    const out = [];
    for (const job of this.jobs.values()) {
      if (job.status !== 'running') continue;
      job.cancelReason = reason;
      try {
        job.controller.abort(new Error(reason));
      } catch {
        // ignore
      }
      out.push(job);
    }
    return out;
  }

  prune() {
    const running = [];
    const finished = [];
    for (const id of this.order) {
      const job = this.jobs.get(id);
      if (!job) continue;
      if (job.status === 'running') running.push(job);
      else finished.push(job);
    }
    for (const job of finished.slice(0, Math.max(0, finished.length - this.maxFinished))) {
      this.jobs.delete(job.id);
    }
    this.order = this.order.filter((id) => this.jobs.has(id));
  }

  /** Public compact list: running first (chronological), then recent finished. */
  list() {
    const running = [];
    const finished = [];
    for (const id of this.order) {
      const job = this.jobs.get(id);
      if (!job) continue;
      const item = {
        id: job.id,
        method: job.method,
        status: job.status,
        startedAt: job.startedAt,
      };
      if (job.accountId) item.accountId = job.accountId;
      if (job.name) item.name = job.name;
      if (job.label) item.label = job.label;
      if (job.finishedAt) item.finishedAt = job.finishedAt;
      if (job.error) item.error = job.error;
      if (job.status === 'running') running.push(item);
      else finished.push(item);
    }
    return [...running, ...finished.slice(-this.maxFinished)];
  }

  runningList() {
    return this.list().filter((j) => j.status === 'running');
  }

  async waitAll(timeoutMs = 5000) {
    const running = [...this.jobs.values()].filter((j) => j.status === 'running');
    if (!running.length) return;
    const deadline = Date.now() + timeoutMs;
    for (const job of running) {
      while (job.status === 'running' && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 50));
      }
      if (job.status === 'running') {
        job.cancelReason = 'shutdown';
        try {
          job.controller.abort(new Error('shutdown'));
        } catch {
          // ignore
        }
      }
    }
  }
}
