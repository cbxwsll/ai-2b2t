// Durable state for the ai-2b2t hub.
// State files (all under dataDir, mode 0600, atomic temp+fsync+rename):
//   plan.json     current plan
//   memory.json   flat key-value memory (<= 200 KiB serialized)
//   accounts.json accounts with AES-256-GCM encrypted passwords
//   runtime.json  last runner snapshot / hello (hub writes <= 1/s while connected)
//   jobs.json     recent RPC jobs (newest first, max 100)
//
// Every operation is synchronous and single-threaded; callers get deep clones so
// they cannot mutate stored state by reference.

import fs from 'node:fs';
import path from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import { HttpError } from './errors.mjs';
import { accountAad, decryptSecret, encryptSecret, isSecretRecord } from './crypto.mjs';
import {
  FORBIDDEN_MEMORY_KEYS,
  LIMITS,
  ROLES,
  isPlainObject,
  normalizeSeedAccount,
} from './validate.mjs';

const PLAN_DEFAULTS = Object.freeze({
  goal: '',
  steps: [],
  currentStepId: null,
  nextStep: null,
  notes: '',
  updatedAt: null,
  updatedBy: null,
});

const PUBLIC_ACCOUNT_FIELDS = ['id', 'name', 'role', 'enabled', 'registered', 'autoRegister', 'note'];

export function jsonClone(value) {
  if (value === undefined) return undefined;
  return JSON.parse(JSON.stringify(value));
}

/** Atomic JSON write: temp file in the same directory, fsync, rename, fsync dir (POSIX). */
export function writeJsonAtomic(file, value, mode = 0o600) {
  const dir = path.dirname(file);
  const tmp = path.join(dir, `.${path.basename(file)}.tmp-${process.pid}-${randomBytes(6).toString('hex')}`);
  const data = `${JSON.stringify(value, null, 2)}\n`;
  let fd;
  try {
    fd = fs.openSync(tmp, 'w', mode);
    fs.writeFileSync(fd, data, 'utf8');
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(tmp, file);
  } catch (err) {
    try {
      if (fd !== undefined) fs.closeSync(fd);
    } catch {
      /* ignore */
    }
    try {
      fs.unlinkSync(tmp);
    } catch {
      /* ignore */
    }
    throw err;
  }
  if (process.platform !== 'win32') {
    try {
      const dfd = fs.openSync(dir, 'r');
      fs.fsyncSync(dfd);
      fs.closeSync(dfd);
    } catch {
      /* directory fsync is best effort */
    }
  }
}

function normalizeStoredStep(raw) {
  if (!isPlainObject(raw)) return null;
  if (typeof raw.id !== 'string' || raw.id.length < 1 || raw.id.length > LIMITS.stepIdChars) return null;
  if (typeof raw.title !== 'string' || raw.title.length > LIMITS.stepTitleChars) return null;
  if (!['pending', 'in_progress', 'done', 'blocked'].includes(raw.status)) return null;
  const step = { id: raw.id, title: raw.title, status: raw.status };
  if (typeof raw.note === 'string' && raw.note.length <= LIMITS.stepNoteChars) step.note = raw.note;
  return step;
}

export class Store {
  constructor({ dataDir, stateKey, seedAccounts = [], logger, limits = LIMITS }) {
    if (!dataDir) throw new Error('Store requires dataDir');
    if (typeof stateKey !== 'string' || stateKey.length === 0) throw new Error('Store requires stateKey');
    this.dataDir = path.resolve(dataDir);
    this.stateKey = stateKey;
    this.seedAccounts = Array.isArray(seedAccounts) ? seedAccounts : [];
    this.logger = logger || null;
    this.limits = limits;

    fs.mkdirSync(this.dataDir, { recursive: true, mode: 0o700 });

    this.planFile = path.join(this.dataDir, 'plan.json');
    this.memoryFile = path.join(this.dataDir, 'memory.json');
    this.accountsFile = path.join(this.dataDir, 'accounts.json');
    this.runtimeFile = path.join(this.dataDir, 'runtime.json');
    this.jobsFile = path.join(this.dataDir, 'jobs.json');

    this._runtimeTimer = null;
    this._runtimeDirty = false;
    this._lastRuntimeWrite = 0;

    this.plan = { ...PLAN_DEFAULTS, steps: [] };
    this.memory = { data: Object.create(null), updatedAt: null, updatedBy: null };
    this.accounts = [];
    this.runtime = {
      updatedAt: null,
      runner: null,
      hello: null,
      lastConnectedAt: null,
      lastDisconnectedAt: null,
    };
    this.jobs = [];

    this._loadPlan();
    this._loadMemory();
    this._loadAccounts();
    this._loadRuntime();
    this._loadJobs();
    this._markInterruptedJobs();
    this._seedAccounts();

    this.logger?.info('store.ready', {
      dataDir: this.dataDir,
      accounts: this.accounts.length,
      planSteps: this.plan.steps.length,
      memoryKeys: Object.keys(this.memory.data).length,
      jobs: this.jobs.length,
      runnerSnapshot: !!this.runtime.runner,
    });
  }

  // ------------------------------------------------------------ files

  _readJson(file) {
    let raw;
    try {
      raw = fs.readFileSync(file, 'utf8');
    } catch (err) {
      if (err.code === 'ENOENT') return null;
      this.logger?.error('store.read_failed', { file: path.basename(file), message: err.message });
      return null;
    }
    try {
      return JSON.parse(raw);
    } catch (err) {
      const backup = `${file}.corrupt-${Date.now()}`;
      try {
        fs.renameSync(file, backup);
      } catch {
        /* ignore */
      }
      this.logger?.error('store.corrupt_file', {
        file: path.basename(file),
        backup: path.basename(backup),
        message: err.message,
      });
      return null;
    }
  }

  // ------------------------------------------------------------ plan

  _loadPlan() {
    const value = this._readJson(this.planFile);
    const plan = { ...PLAN_DEFAULTS, steps: [] };
    if (isPlainObject(value)) {
      if (typeof value.goal === 'string' && value.goal.length <= LIMITS.goalChars) plan.goal = value.goal;
      if (typeof value.notes === 'string' && value.notes.length <= LIMITS.notesChars) plan.notes = value.notes;
      if (typeof value.nextStep === 'string' && value.nextStep.length <= LIMITS.nextStepChars) plan.nextStep = value.nextStep;
      if (typeof value.currentStepId === 'string') plan.currentStepId = value.currentStepId;
      if (typeof value.updatedAt === 'string') plan.updatedAt = value.updatedAt;
      if (typeof value.updatedBy === 'string') plan.updatedBy = value.updatedBy;
      if (Array.isArray(value.steps)) {
        const steps = [];
        for (const raw of value.steps.slice(0, LIMITS.planSteps)) {
          const step = normalizeStoredStep(raw);
          if (step && !steps.some((s) => s.id === step.id)) steps.push(step);
        }
        plan.steps = steps;
      }
      if (plan.currentStepId !== null && !plan.steps.some((s) => s.id === plan.currentStepId)) {
        plan.currentStepId = null;
      }
    }
    this.plan = plan;
  }

  _savePlan() {
    writeJsonAtomic(this.planFile, this.plan);
  }

  getPlan() {
    return jsonClone(this.plan);
  }

  /**
   * Merge a validated plan patch. Scalar fields merge; steps replace.
   * - Explicit currentStepId must reference a step in the resulting plan.
   * - Replacing steps without currentStepId auto-clears a now-dangling currentStepId.
   */
  updatePlan(patch) {
    const now = new Date().toISOString();
    const next = {
      ...this.plan,
      steps: this.plan.steps.map((s) => ({ ...s })),
    };
    if (patch.goal !== undefined) next.goal = patch.goal;
    if (patch.notes !== undefined) next.notes = patch.notes;
    if (patch.nextStep !== undefined) next.nextStep = patch.nextStep;
    if (patch.steps !== undefined) next.steps = patch.steps.map((s) => ({ ...s }));
    if (patch.currentStepId !== undefined) next.currentStepId = patch.currentStepId;

    const stepIds = new Set(next.steps.map((s) => s.id));
    if (
      patch.steps !== undefined &&
      patch.currentStepId === undefined &&
      next.currentStepId !== null &&
      !stepIds.has(next.currentStepId)
    ) {
      next.currentStepId = null;
    }
    if (next.currentStepId !== null && !stepIds.has(next.currentStepId)) {
      throw new HttpError(400, 'validation_error', `currentStepId "${next.currentStepId}" does not match any step id`);
    }

    next.updatedAt = now;
    next.updatedBy = patch.updatedBy !== undefined ? patch.updatedBy : 'agent';
    this.plan = next;
    this._savePlan();
    this.logger?.info('plan.updated', {
      updatedBy: next.updatedBy,
      steps: next.steps.length,
      currentStepId: next.currentStepId,
      hasGoal: next.goal.length > 0,
    });
    return this.getPlan();
  }

  // ------------------------------------------------------------ memory

  _loadMemory() {
    const value = this._readJson(this.memoryFile);
    const data = Object.create(null);
    let updatedAt = null;
    let updatedBy = null;
    if (isPlainObject(value)) {
      if (typeof value.updatedAt === 'string') updatedAt = value.updatedAt;
      if (typeof value.updatedBy === 'string') updatedBy = value.updatedBy;
      if (isPlainObject(value.memory)) {
        for (const [key, item] of Object.entries(value.memory)) {
          if (FORBIDDEN_MEMORY_KEYS.includes(key) || key.length === 0 || key.length > LIMITS.memoryKeyChars) continue;
          data[key] = item;
        }
      }
    }
    this.memory = { data, updatedAt, updatedBy };
  }

  _saveMemory() {
    writeJsonAtomic(this.memoryFile, {
      version: 1,
      updatedAt: this.memory.updatedAt,
      updatedBy: this.memory.updatedBy,
      memory: this.memory.data,
    });
  }

  getMemory() {
    return jsonClone(this.memory.data) ?? {};
  }

  /**
   * Apply a validated memory patch: deletes first, then sets (set wins if a key
   * appears in both). Enforces the total serialized size limit before committing.
   */
  updateMemory(patch) {
    const now = new Date().toISOString();
    const next = Object.assign(Object.create(null), this.memory.data);
    for (const key of patch.delete || []) {
      if (FORBIDDEN_MEMORY_KEYS.includes(key)) {
        throw new HttpError(400, 'validation_error', `memory key "${key}" is reserved`);
      }
      if (Object.hasOwn(next, key)) delete next[key];
    }
    for (const [key, value] of Object.entries(patch.set || {})) {
      if (FORBIDDEN_MEMORY_KEYS.includes(key)) {
        throw new HttpError(400, 'validation_error', `memory key "${key}" is reserved`);
      }
      next[key] = value;
    }
    const bytes = Buffer.byteLength(JSON.stringify(next));
    if (bytes > this.limits.memoryBytes) {
      throw new HttpError(
        400,
        'memory_limit_exceeded',
        `memory would be ${bytes} bytes after this update; limit is ${this.limits.memoryBytes} bytes`,
      );
    }
    this.memory = { data: next, updatedAt: now, updatedBy: patch.updatedBy !== undefined ? patch.updatedBy : 'agent' };
    this._saveMemory();
    this.logger?.info('memory.updated', {
      updatedBy: this.memory.updatedBy,
      keys: Object.keys(next).length,
      bytes,
    });
    return this.getMemory();
  }

  // ------------------------------------------------------------ accounts

  _normalizeStoredAccount(raw) {
    if (!isPlainObject(raw)) return null;
    if (typeof raw.id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,39}$/.test(raw.id)) return null;
    if (typeof raw.name !== 'string' || raw.name.trim().length === 0) return null;
    if (!ROLES.includes(raw.role)) return null;
    if (!isSecretRecord(raw.passwordEnc)) return null;
    return {
      id: raw.id,
      name: raw.name,
      role: raw.role,
      enabled: raw.enabled !== false,
      registered: raw.registered === true,
      autoRegister: raw.autoRegister === true,
      note: typeof raw.note === 'string' ? raw.note : '',
      passwordEnc: raw.passwordEnc,
      createdAt: typeof raw.createdAt === 'string' ? raw.createdAt : null,
      updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : null,
    };
  }

  _loadAccounts() {
    const value = this._readJson(this.accountsFile);
    const list = isPlainObject(value) && Array.isArray(value.accounts) ? value.accounts : [];
    this.accounts = [];
    list.forEach((raw, index) => {
      const account = this._normalizeStoredAccount(raw);
      if (!account) {
        this.logger?.warn('accounts.invalid_entry_skipped', { index });
        return;
      }
      if (this.accounts.some((a) => a.id === account.id)) {
        this.logger?.warn('accounts.duplicate_id_skipped', { id: account.id });
        return;
      }
      this.accounts.push(account);
    });
  }

  _saveAccounts() {
    writeJsonAtomic(this.accountsFile, {
      version: 1,
      updatedAt: new Date().toISOString(),
      accounts: this.accounts,
    });
  }

  /** Seed accounts from the seed file: add missing ones, never overwrite existing records. */
  _seedAccounts() {
    if (!this.seedAccounts.length) return;
    let added = 0;
    this.seedAccounts.forEach((raw, index) => {
      let seed;
      try {
        seed = normalizeSeedAccount(raw, index);
      } catch (err) {
        this.logger?.warn('accounts.seed_skipped', { index, message: err.message });
        return;
      }
      // Register the password for redaction even when the account already exists.
      this.logger?.addSecret(seed.password);
      if (this.accounts.some((a) => a.id === seed.id)) return; // never overwrite existing (e.g. changed password)
      const now = new Date().toISOString();
      try {
        this.accounts.push({
          id: seed.id,
          name: seed.name,
          role: seed.role,
          enabled: seed.enabled,
          registered: false,
          autoRegister: seed.autoRegister,
          note: seed.note,
          passwordEnc: encryptSecret(seed.password, this.stateKey, accountAad(seed.id)),
          createdAt: now,
          updatedAt: now,
        });
        added += 1;
        this.logger?.info('accounts.seeded', { id: seed.id, role: seed.role });
      } catch (err) {
        this.logger?.error('accounts.seed_failed', { id: seed.id, message: err.message });
      }
    });
    if (added > 0) this._saveAccounts();
  }

  _publicAccount(account) {
    const out = {};
    for (const field of PUBLIC_ACCOUNT_FIELDS) out[field] = account[field];
    return out;
  }

  listPublicAccounts() {
    return this.accounts.map((a) => this._publicAccount(a));
  }

  /**
   * Upsert a validated account patch.
   * - Adding: needs role, name, password. id defaults to role; a supplied free id is used.
   * - Updating: id targets the record; omitted fields keep old values, including password.
   */
  upsertAccount(patch) {
    const now = new Date().toISOString();
    let index = -1;
    if (patch.id !== undefined) index = this.accounts.findIndex((a) => a.id === patch.id);
    let action;
    let id;
    let passwordChanged = false;

    if (index === -1) {
      if (!patch.role) {
        throw new HttpError(400, 'validation_error', 'role is required when adding an account (owner|primary|alt)');
      }
      id = patch.id !== undefined ? patch.id : patch.role;
      if (this.accounts.some((a) => a.id === id)) {
        throw new HttpError(
          409,
          'account_exists',
          `account id "${id}" already exists; supply a unique "id" to add another ${patch.role} account`,
        );
      }
      if (this.accounts.length >= this.limits.accounts) {
        throw new HttpError(400, 'validation_error', `account limit reached (${this.limits.accounts})`);
      }
      if (!patch.name) throw new HttpError(400, 'validation_error', 'name is required when adding an account');
      if (!patch.password) throw new HttpError(400, 'validation_error', 'password is required when adding an account');
      this.accounts.push({
        id,
        name: patch.name,
        role: patch.role,
        enabled: patch.enabled !== undefined ? patch.enabled : true,
        registered: patch.registered !== undefined ? patch.registered : false,
        autoRegister: patch.autoRegister !== undefined ? patch.autoRegister : patch.role === 'primary',
        note: patch.note !== undefined ? patch.note : '',
        passwordEnc: encryptSecret(patch.password, this.stateKey, accountAad(id)),
        createdAt: now,
        updatedAt: now,
      });
      if (patch.password) {
        this.logger?.addSecret(patch.password);
        passwordChanged = true;
      }
      action = 'added';
    } else {
      const account = this.accounts[index];
      id = account.id;
      if (patch.name !== undefined) account.name = patch.name;
      if (patch.role !== undefined) account.role = patch.role;
      if (patch.enabled !== undefined) account.enabled = patch.enabled;
      if (patch.registered !== undefined) account.registered = patch.registered;
      if (patch.autoRegister !== undefined) account.autoRegister = patch.autoRegister;
      if (patch.note !== undefined) account.note = patch.note;
      if (patch.password !== undefined) {
        account.passwordEnc = encryptSecret(patch.password, this.stateKey, accountAad(account.id));
        this.logger?.addSecret(patch.password);
        passwordChanged = true;
      }
      account.updatedAt = now;
      action = 'updated';
    }

    this._saveAccounts();
    this.logger?.info('account.upserted', { id, role: patch.role, action, passwordChanged });
    return this.listPublicAccounts();
  }

  deleteAccount(id) {
    const index = this.accounts.findIndex((a) => a.id === id);
    if (index === -1) throw new HttpError(404, 'account_not_found', `account "${id}" not found`);
    this.accounts.splice(index, 1);
    this._saveAccounts();
    this.logger?.info('account.deleted', { id });
    return this.listPublicAccounts();
  }

  /** Fresh decrypt of every account, for GET /api/runner/config (runner token only). */
  getRunnerAccounts() {
    const out = [];
    for (const account of this.accounts) {
      let password;
      try {
        password = decryptSecret(account.passwordEnc, this.stateKey, accountAad(account.id));
      } catch (err) {
        this.logger?.error('accounts.decrypt_failed', { id: account.id, message: err.message });
        throw new Error(`unable to decrypt password for account "${account.id}"`);
      }
      this.logger?.addSecret(password);
      out.push({
        id: account.id,
        name: account.name,
        password,
        role: account.role,
        enabled: account.enabled,
        autoRegister: account.autoRegister,
        note: account.note,
      });
    }
    return out;
  }

  // ------------------------------------------------------------ runtime / runner snapshot

  _loadRuntime() {
    const value = this._readJson(this.runtimeFile);
    const wasOnline = isPlainObject(value?.runner) && value.runner.online === true;
    const runtime = {
      updatedAt: null,
      runner: null,
      hello: null,
      lastConnectedAt: null,
      lastDisconnectedAt: null,
    };
    if (isPlainObject(value)) {
      if (typeof value.updatedAt === 'string') runtime.updatedAt = value.updatedAt;
      if (typeof value.lastConnectedAt === 'string') runtime.lastConnectedAt = value.lastConnectedAt;
      if (typeof value.lastDisconnectedAt === 'string') runtime.lastDisconnectedAt = value.lastDisconnectedAt;
      if (isPlainObject(value.hello)) {
        const hello = value.hello;
        runtime.hello = {
          name: typeof hello.name === 'string' ? hello.name : 'runner',
          hostname: typeof hello.hostname === 'string' ? hello.hostname : '',
          version: typeof hello.version === 'string' ? hello.version : '',
          startedAt: typeof hello.startedAt === 'string' ? hello.startedAt : null,
          connectedAt: typeof hello.connectedAt === 'string' ? hello.connectedAt : null,
        };
      }
      if (isPlainObject(value.runner)) {
        runtime.runner = jsonClone(value.runner);
        runtime.runner.online = false; // hub was restarted: no live WS
      }
    }
    this.runtime = runtime;
    if (wasOnline) {
      // Persist the offline transition observed at startup.
      this._runtimeDirty = true;
      this._writeRuntime();
    }
  }

  _writeRuntime() {
    this._cancelRuntimeTimer();
    this._lastRuntimeWrite = Date.now();
    try {
      this.runtime.updatedAt = new Date().toISOString();
      writeJsonAtomic(this.runtimeFile, { version: 1, ...this.runtime });
      this._runtimeDirty = false;
    } catch (err) {
      this.logger?.error('store.runtime_write_failed', { message: err.message });
    }
  }

  _cancelRuntimeTimer() {
    if (this._runtimeTimer) {
      clearTimeout(this._runtimeTimer);
      this._runtimeTimer = null;
    }
  }

  /** Throttle runtime.json writes to at most one per second, with a trailing write. */
  _scheduleRuntimeWrite(immediate = false) {
    this._runtimeDirty = true;
    if (immediate) {
      this._writeRuntime();
      return;
    }
    const elapsed = Date.now() - this._lastRuntimeWrite;
    if (elapsed >= 1000) {
      this._writeRuntime();
      return;
    }
    if (!this._runtimeTimer) {
      this._runtimeTimer = setTimeout(() => {
        this._runtimeTimer = null;
        if (this._runtimeDirty) this._writeRuntime();
      }, 1000 - elapsed);
      this._runtimeTimer.unref?.();
    }
  }

  flush() {
    if (this._runtimeDirty || this._runtimeTimer) {
      if (this._runtimeDirty) this._writeRuntime();
      else this._cancelRuntimeTimer();
    }
  }

  markRunnerConnected(now = new Date().toISOString()) {
    this.runtime.lastConnectedAt = now;
    this.runtime.updatedAt = now;
    if (this.runtime.runner) this.runtime.runner.online = true;
    this._scheduleRuntimeWrite();
  }

  markRunnerOffline(now = new Date().toISOString()) {
    if (this.runtime.runner) this.runtime.runner.online = false;
    this.runtime.lastDisconnectedAt = now;
    this.runtime.updatedAt = now;
    this._runtimeDirty = true;
    this._writeRuntime();
  }

  setRunnerHello(info, connectedAt = new Date().toISOString()) {
    this.runtime.hello = {
      name: info?.name || 'runner',
      hostname: info?.hostname || '',
      version: info?.version || '',
      startedAt: info?.startedAt ?? null,
      connectedAt,
    };
    this.runtime.lastConnectedAt = connectedAt;
    this.runtime.updatedAt = new Date().toISOString();
    if (this.runtime.runner) this.runtime.runner.online = true;
    this._scheduleRuntimeWrite();
  }

  /** Store the latest full runner snapshot (online is hub-controlled). Returns false if invalid/oversized. */
  setRunnerState(state) {
    if (!isPlainObject(state)) return false;
    let snapshot;
    try {
      const bytes = Buffer.byteLength(JSON.stringify(state));
      if (bytes > this.limits.wsMessageBytes) return false;
      snapshot = jsonClone(state);
    } catch {
      return false;
    }
    snapshot.online = true;
    if (typeof snapshot.updatedAt !== 'string' || !snapshot.updatedAt) snapshot.updatedAt = new Date().toISOString();
    this.runtime.runner = snapshot;
    this.runtime.updatedAt = new Date().toISOString();
    this._scheduleRuntimeWrite();
    return true;
  }

  _skeleton(hello) {
    return {
      online: false,
      runner: {
        name: hello.name || 'runner',
        hostname: hello.hostname || '',
        version: hello.version || '',
        startedAt: hello.startedAt ?? null,
        connectedAt: hello.connectedAt ?? null,
      },
      updatedAt: hello.connectedAt ?? null,
      desired: [],
      accounts: [],
      slots: { login: 0, queue: 0, main: 0, maxLogin: 1, maxMain: 2 },
      activeAccountId: null,
      jobs: [],
      limits: { maxLogin: 1, maxMain: 2 },
    };
  }

  /**
   * Runner view for GET /api/state.
   * - online=true: latest snapshot with online:true (or a skeleton from hello).
   * - online=false: last snapshot kept with online:false; null if never seen.
   */
  getRunnerView(online) {
    const hello = this.runtime.hello;
    const stored = this.runtime.runner;
    let view;
    if (stored) {
      view = jsonClone(stored);
    } else if (hello) {
      view = this._skeleton(hello);
    } else {
      return null;
    }
    view.online = !!online;
    if (!isPlainObject(view.runner) && hello) {
      view.runner = {
        name: hello.name || 'runner',
        hostname: hello.hostname || '',
        version: hello.version || '',
        startedAt: hello.startedAt ?? null,
        connectedAt: hello.connectedAt ?? null,
      };
    }
    if (!view.updatedAt) view.updatedAt = hello?.connectedAt ?? null;
    return view;
  }

  // ------------------------------------------------------------ jobs

  _loadJobs() {
    const value = this._readJson(this.jobsFile);
    const list = isPlainObject(value) && Array.isArray(value.jobs) ? value.jobs : [];
    const jobs = [];
    for (const raw of list.slice(0, this.limits.jobs)) {
      if (!isPlainObject(raw)) continue;
      if (typeof raw.id !== 'string' || typeof raw.method !== 'string') continue;
      if (!['pending', 'done', 'failed'].includes(raw.status)) continue;
      if (typeof raw.startedAt !== 'string') continue;
      const job = { id: raw.id, method: raw.method, status: raw.status, startedAt: raw.startedAt };
      if (raw.status === 'done') job.result = raw.result === undefined ? null : raw.result;
      if (raw.status === 'failed') {
        job.error = isPlainObject(raw.error)
          ? { code: String(raw.error.code || 'runner_error'), message: String(raw.error.message || 'Runner reported an error') }
          : { code: 'runner_error', message: 'Runner reported an error' };
      }
      if (typeof raw.finishedAt === 'string') job.finishedAt = raw.finishedAt;
      if (!jobs.some((j) => j.id === job.id)) jobs.push(job);
    }
    this.jobs = jobs;
  }

  _saveJobs() {
    writeJsonAtomic(this.jobsFile, { version: 1, updatedAt: new Date().toISOString(), jobs: this.jobs });
  }

  _markInterruptedJobs() {
    const now = new Date().toISOString();
    let changed = false;
    for (const job of this.jobs) {
      if (job.status !== 'pending') continue;
      job.status = 'failed';
      job.error = { code: 'hub_restarted', message: 'Hub restarted before the runner responded' };
      job.finishedAt = now;
      changed = true;
    }
    if (changed) {
      this._saveJobs();
      this.logger?.warn('jobs.interrupted_marked_failed', { count: this.jobs.filter((j) => j.status === 'failed' && j.error?.code === 'hub_restarted').length });
    }
  }

  createJob(method) {
    const job = { id: randomUUID(), method, status: 'pending', startedAt: new Date().toISOString() };
    this.jobs.unshift(job);
    if (this.jobs.length > this.limits.jobs) this.jobs.length = this.limits.jobs;
    this._saveJobs();
    return jsonClone(job);
  }

  completeJob(id, { status, result, error }) {
    if (status !== 'done' && status !== 'failed') throw new Error('completeJob: invalid status');
    const job = this.jobs.find((j) => j.id === id);
    if (!job || job.status !== 'pending') return null;
    job.status = status;
    job.finishedAt = new Date().toISOString();
    if (status === 'done') {
      job.result = result === undefined ? null : result;
      delete job.error;
    } else {
      job.error = error;
      delete job.result;
    }
    this._saveJobs();
    return jsonClone(job);
  }

  failJob(id, error) {
    return this.completeJob(id, { status: 'failed', error });
  }

  /** Fail every pending job (runner disconnect/replace, hub shutdown). Returns the failed jobs. */
  failPending(error) {
    const now = new Date().toISOString();
    const failed = [];
    for (const job of this.jobs) {
      if (job.status !== 'pending') continue;
      job.status = 'failed';
      job.error = error;
      job.finishedAt = now;
      failed.push(jsonClone(job));
    }
    if (failed.length) this._saveJobs();
    return failed;
  }

  getJob(id) {
    const job = this.jobs.find((j) => j.id === id);
    return job ? jsonClone(job) : null;
  }

  listJobs() {
    return this.jobs.map((j) => jsonClone(j));
  }

  countPending() {
    let count = 0;
    for (const job of this.jobs) if (job.status === 'pending') count += 1;
    return count;
  }
}

export { PLAN_DEFAULTS, PUBLIC_ACCOUNT_FIELDS };
