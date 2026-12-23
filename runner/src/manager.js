// Account/process manager: owns the account catalog, desired list, MCC child
// processes, bot state files, MCP clients, slot-aware scheduling, retries,
// timeouts and cleanup.
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import {
  ACTIVE_PHASES,
  LOGIN_SLOT_PHASES,
  chooseStarts,
  computeSlots,
  isActivePhase,
  nextRetryDelay,
} from './scheduler.js';
import { instancePaths, generateMccConfig, buildMccCommand } from './mcc-config.js';
import { McpClient } from './mcp-client.js';
import { normalizeAccounts, publicAccount, buildPortMap } from './config.js';
import { RpcError, CancelledError, fail, isCancelled } from './errors.js';
import {
  nowIso,
  sleep,
  randomToken,
  ensureDir,
  atomicWriteFile,
  atomicWriteJson,
  readJsonFile,
  readJsonFileSync,
  truncate,
  errorText,
} from './util.js';

const execFileP = promisify(execFile);

const BOT_LIMIT_PATTERNS = [/您被检测为机器人限制进入/, /检测为机器人/, /机器人限制进入/, /bot.?verification/i];
const CHAT_WARNING_PATTERNS = [/请规范发言/, /Too many messages/i, /slow down/i, /too fast/i];
const MAIN_PHASES_FOR_MCP = new Set(['login', 'register', 'compass', 'queue', 'main']);

export function isBotLimitMessage(text) {
  if (!text) return false;
  return BOT_LIMIT_PATTERNS.some((re) => re.test(String(text)));
}

export function isChatWarningMessage(text) {
  if (!text) return false;
  return CHAT_WARNING_PATTERNS.some((re) => re.test(String(text)));
}

function num(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function normalizePosition(pos, fallbackDimension = 'minecraft:overworld') {
  if (!pos || typeof pos !== 'object') return null;
  const x = num(pos.x);
  const y = num(pos.y);
  const z = num(pos.z);
  if (x === null || y === null || z === null) return null;
  return { x, y, z, dimension: pos.dimension || fallbackDimension };
}

/**
 * Map the bot state-file phase/fields to the runner's account phase.
 * Bot phases: connecting|login|register|login_success|entering|queue|main|disconnected|error
 * Runner phases: launching|connecting|login|register|compass|queue|main|disconnected|error|stopped
 */
export function mapBotPhase(data) {
  if (!data || typeof data !== 'object') return 'connecting';
  const p = String(data.phase || '');
  const server = String(data.server || '');
  if (p === 'error') return 'error';
  if (p === 'disconnected') return 'disconnected';
  // Main is detected by the bot's server/gamemode fields too. Login server is
  // ADVENTURE (2); main is SURVIVAL (0).
  const gm = data.gameMode ?? data.gamemode;
  const survival = gm === 0 || gm === '0' || /survival/i.test(String(gm ?? ''));
  if (p === 'main' || server === 'main' || (survival && data.loggedIn !== false && p !== 'login' && p !== 'register')) {
    return 'main';
  }
  if (p === 'queue') return 'queue';
  if (p === 'login_success' || p === 'entering' || p === 'compass') return 'compass';
  if (p === 'register') return 'register';
  if (p === 'login') return 'login';
  if (p === 'connecting') return 'connecting';
  if (p === 'launching') return 'launching';
  return 'connecting';
}

function normalizeServer(server, phase) {
  const s = String(server || '').toLowerCase();
  if (s === 'main') return 'main';
  if (s === 'login' || s === 'queue') return 'login';
  if (phase === 'main') return 'main';
  if (LOGIN_SLOT_PHASES.has(phase) && phase !== 'launching' && phase !== 'connecting') return 'login';
  return 'unknown';
}

export class AccountManager extends EventEmitter {
  constructor({ config, logger, redactor, catalog = [] }) {
    super();
    this.config = config;
    this.logger = logger;
    this.redactor = redactor;
    this.records = new Map();
    this.catalog = [];
    this.catalogById = new Map();
    this.memory = {};
    this.portMap = new Map();
    this.desired = [];
    this.timer = null;
    this.stopping = false;
    this.tickBusy = false;
    this.tickQueued = false;
    this.startedAt = nowIso();
    this.setCatalog(catalog, { initial: true });
  }

  // ---------------------------------------------------------------- catalog

  createRecord(acc, port) {
    const now = nowIso();
    const paths = instancePaths(this.config, acc.id);
    return {
      id: acc.id,
      name: acc.name,
      role: acc.role,
      enabled: acc.enabled !== false,
      password: acc.password || '',
      autoRegister: acc.autoRegister !== false,
      note: acc.note || '',
      port,
      paths,
      instanceDir: paths.dir,
      // public state
      phase: 'stopped',
      since: now,
      server: 'unknown',
      queuePosition: null,
      position: null,
      health: null,
      food: null,
      saturation: null,
      lastError: null,
      registered: false,
      jobId: null,
      warnings: [],
      retryAt: null,
      // internal
      child: null,
      pid: null,
      spawnedAt: 0,
      stateSeen: false,
      stateLastWriteAt: 0,
      stateMtimeMs: 0,
      stateData: null,
      stateUpdatedAt: null,
      prompt: 'none',
      quizQuestion: null,
      lastAnswer: null,
      gameMode: null,
      onlinePlayers: null,
      sawRegisterPrompt: false,
      mcp: null,
      mcpToken: null,
      mcpReady: false,
      attempts: 0,
      autoRetry: true,
      blockedUntil: 0,
      stopRequested: false,
      killReason: null,
      orphaned: false,
      logStream: null,
      lastChat: null,
      lastChatAt: 0,
      chatQueue: Promise.resolve(),
      dmLog: [],
      launchGen: 0,
    };
  }

  setCatalog(accounts, { initial = false } = {}) {
    const normalized = normalizeAccounts(accounts);
    const newIds = new Set(normalized.map((a) => a.id));
    for (const a of normalized) if (a.password) this.redactor.add(a.password);
    this.catalog = normalized;
    this.catalogById = new Map(normalized.map((a) => [a.id, a]));
    this.portMap = buildPortMap(this.config, normalized);

    for (const a of normalized) {
      let rec = this.records.get(a.id);
      if (!rec) {
        rec = this.createRecord(a, this.portMap.get(a.id) || this.config.mcpPortBase);
        this.records.set(a.id, rec);
      } else {
        rec.name = a.name;
        rec.role = a.role;
        rec.enabled = a.enabled !== false;
        rec.password = a.password || '';
        rec.autoRegister = a.autoRegister !== false;
        rec.note = a.note || '';
        const port = this.portMap.get(a.id);
        if (port && !(rec.child && rec.child.exitCode === null)) rec.port = port;
        rec.orphaned = false;
      }
    }

    // Removed from catalog: stop and retire.
    for (const [id, rec] of [...this.records.entries()]) {
      if (newIds.has(id)) continue;
      rec.orphaned = true;
      rec.enabled = false;
      this.desired = this.desired.filter((d) => d.accountId !== id);
      if (rec.child && rec.child.exitCode === null) {
        rec.stopRequested = true;
        this.emit('stopping', { accountId: id, reason: 'account_removed' });
        this.terminate(rec, { graceful: false, reason: 'stop' }).catch(() => {});
      } else if (isActivePhase(rec.phase)) {
        this.resetStopped(rec);
        this.records.delete(id);
      } else {
        this.records.delete(id);
      }
    }

    // Disabled accounts: remove from desired and stop if active.
    for (const a of normalized) {
      if (a.enabled !== false) continue;
      const rec = this.records.get(a.id);
      if (!rec) continue;
      this.desired = this.desired.filter((d) => d.accountId !== a.id);
      if (rec.child && rec.child.exitCode === null) {
        rec.stopRequested = true;
        this.emit('stopping', { accountId: a.id, reason: 'account_disabled' });
        this.terminate(rec, { graceful: false, reason: 'stop' }).catch(() => {});
      } else if (isActivePhase(rec.phase)) {
        this.resetStopped(rec);
      }
    }

    this.desired = this.desired.filter((d) => {
      const rec = this.records.get(d.accountId);
      return rec && rec.enabled !== false && !rec.orphaned;
    });

    if (!initial) this.emitChange();
  }

  getCatalog() {
    return this.catalog.map(publicAccount);
  }

  getCatalogEntry(id) {
    return this.catalogById.get(id) || null;
  }

  setMemory(memory) {
    this.memory = memory && typeof memory === 'object' && !Array.isArray(memory) ? memory : {};
  }

  getRecord(id) {
    return this.records.get(id) || null;
  }

  // ---------------------------------------------------------------- lifecycle

  start() {
    if (this.timer) return;
    this.timer = setInterval(() => {
      this.tick().catch((err) => this.logger.error('tick failed:', errorText(err)));
    }, Math.max(50, Number(this.config.statePollMs) || 250));
    this.tick().catch((err) => this.logger.error('tick failed:', errorText(err)));
  }

  async shutdown() {
    this.stopping = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    const ids = [...new Set([...this.desired.map((d) => d.accountId), ...this.records.keys()])];
    await this.stopAccounts(ids, { reason: 'shutdown' });
  }

  /** Remove stale MCC processes/files left behind by a previous runner. */
  async sweepStale() {
    if (!this.config.cleanupStaleOnStart) return;
    for (const acc of this.catalog) {
      const rec = this.records.get(acc.id);
      if (!rec) continue;
      const { pidFile, configFile, stateFile } = rec.paths;
      let pid = null;
      try {
        const info = readJsonFileSync(pidFile);
        if (info && Number.isInteger(info.pid)) pid = info.pid;
      } catch {
        // ignore
      }
      if (pid && pid !== process.pid) {
        try {
          const ours = await this.isOurMccProcess(pid, rec);
          if (ours) {
            this.logger.warn(`killing stale MCC process pid=${pid} for account ${acc.id}`);
            await this.killPid(pid);
          }
        } catch (err) {
          this.logger.debug(`stale process check failed for ${acc.id}:`, errorText(err));
        }
      }
      for (const f of [configFile, stateFile, pidFile]) {
        await fsp.rm(f, { force: true }).catch(() => {});
      }
    }
  }

  async isOurMccProcess(pid, rec) {
    if (process.platform === 'win32') {
      const script = `$ErrorActionPreference='SilentlyContinue'; $p = Get-CimInstance Win32_Process -Filter "ProcessId=${Number(pid)}"; if ($p) { [pscustomobject]@{ Name = $p.Name; CommandLine = $p.CommandLine } | ConvertTo-Json -Compress }`;
      const { stdout } = await execFileP('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
        timeout: 10000,
        windowsHide: true,
      });
      const text = String(stdout || '').trim();
      if (!text) return false;
      let info;
      try {
        info = JSON.parse(text);
      } catch {
        return false;
      }
      const cmd = String(info.CommandLine || '').toLowerCase().replace(/\\/g, '/');
      const dir = rec.instanceDir.toLowerCase().replace(/\\/g, '/');
      return cmd.includes(dir) || cmd.includes(`instances/${rec.id}/`);
    }
    try {
      const cmd = (await fsp.readFile(`/proc/${pid}/cmdline`, 'utf8')).replace(/\0/g, ' ');
      return cmd.toLowerCase().replace(/\\/g, '/').includes(rec.instanceDir.toLowerCase().replace(/\\/g, '/'));
    } catch {
      return false;
    }
  }

  // ---------------------------------------------------------------- desired

  isDesired(id) {
    return this.desired.some((d) => d.accountId === id);
  }

  addDesired(ids) {
    const now = Date.now();
    let changed = false;
    for (const id of ids) {
      const rec = this.records.get(id);
      if (!rec || rec.enabled === false || rec.orphaned) continue;
      if (!this.isDesired(id)) {
        this.desired.push({ accountId: id, target: id });
        changed = true;
      }
      // An explicit start re-arms an account that was blocked (bot limit) or
      // backing off. The server-imposed cooldown is still respected.
      rec.autoRetry = true;
      if (rec.blockedUntil && rec.blockedUntil > now) {
        rec.retryAt = nowIso(rec.blockedUntil);
      } else {
        rec.blockedUntil = 0;
        if (!isActivePhase(rec.phase) && !(rec.child && rec.child.exitCode === null)) {
          rec.retryAt = nowIso(now);
          rec.attempts = 0;
        }
      }
    }
    if (changed) this.emitChange();
    return changed;
  }

  removeDesired(ids) {
    const set = new Set(ids);
    const before = this.desired.length;
    this.desired = this.desired.filter((d) => !set.has(d.accountId));
    if (this.desired.length !== before) this.emitChange();
  }

  getDesired() {
    return this.desired.map((d) => ({ accountId: d.accountId, target: d.target || d.accountId }));
  }

  resetStopped(rec) {
    rec.phase = 'stopped';
    rec.since = nowIso();
    rec.lastError = null;
    rec.queuePosition = null;
    rec.server = 'unknown';
    rec.retryAt = null;
    rec.attempts = 0;
    rec.stopRequested = false;
    rec.killReason = null;
    rec.mcpReady = false;
    rec.launchGen = (rec.launchGen || 0) + 1;
  }

  /**
   * Stop the selected accounts and remove them from the desired list.
   * Returns when the processes have exited (or the kill timed out).
   */
  async stopAccounts(ids, { reason = 'stop' } = {}) {
    const set = new Set(ids);
    this.desired = this.desired.filter((d) => !set.has(d.accountId));
    const recs = [...set].map((id) => this.records.get(id)).filter(Boolean);
    for (const rec of recs) {
      rec.stopRequested = true;
      rec.retryAt = null;
      this.emit('stopping', { accountId: rec.id, reason });
    }
    const active = recs.filter((r) => r.child && r.child.exitCode === null);
    for (const rec of active) {
      await this.terminate(rec, { graceful: true, reason: reason === 'shutdown' ? 'shutdown' : 'stop' });
    }
    // Accounts that were already dead but in an error/disconnected phase become stopped.
    for (const rec of recs) {
      if (rec.child && rec.child.exitCode === null) {
        this.logger.warn(`account ${rec.id}: process pid=${rec.child.pid} did not exit during stop`);
        continue;
      }
      if (!rec.orphaned) this.resetStopped(rec);
      else this.records.delete(rec.id);
    }
    this.emitChange();
  }

  // ---------------------------------------------------------------- scheduling

  async tick() {
    if (this.stopping) return;
    if (this.tickBusy) {
      this.tickQueued = true;
      return;
    }
    this.tickBusy = true;
    try {
      do {
        this.tickQueued = false;
        await this.pollStates();
        await this.enforceState();
        this.schedule();
      } while (this.tickQueued && !this.stopping);
    } finally {
      this.tickBusy = false;
    }
  }

  async pollStates() {
    for (const rec of this.records.values()) {
      if (!rec.child || rec.child.exitCode !== null) continue;
      try {
        const st = await fsp.stat(rec.paths.stateFile);
        if (st.mtimeMs === rec.stateMtimeMs) continue;
        const data = await readJsonFile(rec.paths.stateFile);
        if (!data || typeof data !== 'object') continue;
        rec.stateMtimeMs = st.mtimeMs;
        rec.stateSeen = true;
        rec.stateLastWriteAt = Date.now();
        this.applyState(rec, data);
      } catch (err) {
        if (err && err.code === 'ENOENT') continue;
        // A partially-written state file is possible; retry on the next tick.
        this.logger.debug(`state read failed for ${rec.id}:`, errorText(err));
      }
    }
  }

  applyState(rec, data) {
    const now = Date.now();
    rec.stateData = data;
    const updated = Date.parse(data.updatedAt || '');
    rec.stateUpdatedAt = Number.isFinite(updated) ? updated : now;
    if (data.prompt !== undefined) rec.prompt = String(data.prompt || 'none');
    if (data.quizQuestion !== undefined) rec.quizQuestion = data.quizQuestion ?? null;
    if (data.lastAnswer !== undefined) rec.lastAnswer = data.lastAnswer ?? null;
    if (data.onlinePlayers !== undefined) rec.onlinePlayers = num(data.onlinePlayers);
    if (data.gameMode !== undefined) rec.gameMode = data.gameMode;
    if (data.gamemode !== undefined) rec.gameMode = data.gamemode;
    const pos = normalizePosition(data.position, rec.position?.dimension || 'minecraft:overworld');
    if (pos) rec.position = pos;
    if (data.health !== undefined && num(data.health) !== null) rec.health = num(data.health);
    if (data.food !== undefined && num(data.food) !== null) rec.food = num(data.food);
    if (data.saturation !== undefined && num(data.saturation) !== null) rec.saturation = num(data.saturation);

    const lastError = typeof data.lastError === 'string' && data.lastError.trim() ? data.lastError.trim() : null;
    if (lastError) rec.lastError = lastError;

    if (data.phase === 'register' || data.prompt === 'register') rec.sawRegisterPrompt = true;
    if (data.registered === true || data.loggedIn === true) rec.registered = true;
    if (
      rec.sawRegisterPrompt &&
      ['login_success', 'entering', 'compass', 'queue', 'main'].includes(String(data.phase))
    ) {
      rec.registered = true;
    }

    // Bot verification cooldown: no tight reconnect loop.
    if (lastError && isBotLimitMessage(lastError)) {
      this.handleBotLimit(rec, lastError);
      return;
    }

    const nextPhase = mapBotPhase(data);
    if (nextPhase === 'error' || nextPhase === 'disconnected') {
      const message = lastError || (nextPhase === 'error' ? `bot reported error (last phase ${rec.phase})` : 'disconnected from server');
      this.markInactive(rec, nextPhase, message);
      return;
    }

    const prevPhase = rec.phase;
    rec.phase = nextPhase;
    rec.server = normalizeServer(data.server, nextPhase);
    rec.queuePosition = nextPhase === 'queue' && data.queuePosition != null && num(data.queuePosition) !== null ? num(data.queuePosition) : null;
    if (lastError) rec.lastError = lastError;
    else if (nextPhase === 'queue' || nextPhase === 'main') rec.lastError = null;

    if (nextPhase === 'main') {
      rec.server = 'main';
      rec.attempts = 0;
      rec.retryAt = null;
    } else if (nextPhase === 'queue') {
      rec.attempts = 0;
      rec.retryAt = null;
    }
    if (nextPhase !== prevPhase) {
      rec.since = nowIso(now);
      this.logger.info(`account ${rec.id}: ${prevPhase} -> ${nextPhase}${rec.server !== 'unknown' ? ` (${rec.server})` : ''}`);
      this.emit('phase', { accountId: rec.id, phase: nextPhase, previous: prevPhase });
      this.emitChange();
    } else {
      this.emitChange();
    }
  }

  markInactive(rec, phase, message) {
    const prev = rec.phase;
    const now = Date.now();
    rec.phase = phase;
    rec.since = nowIso(now);
    rec.lastError = message || rec.lastError;
    rec.queuePosition = null;
    rec.server = 'unknown';
    rec.mcpReady = false;
    rec.stateSeen = true;
    if (prev !== phase) {
      this.logger.warn(`account ${rec.id}: ${prev} -> ${phase} (${truncate(message || '', 160)})`);
      this.emit('phase', { accountId: rec.id, phase, previous: prev });
    }
    this.emitChange();
    if (rec.child && rec.child.exitCode === null) {
      rec.killReason = 'inactive';
      this.terminate(rec, { graceful: false, reason: 'inactive' }).catch(() => {});
    }
  }

  handleBotLimit(rec, message, { noKill = false } = {}) {
    const now = Date.now();
    rec.blockedUntil = now + Math.max(0, Number(this.config.botLimitCooldownMs) || 0);
    rec.autoRetry = false;
    rec.retryAt = nowIso(rec.blockedUntil);
    rec.phase = 'error';
    rec.since = nowIso(now);
    rec.lastError = message;
    rec.queuePosition = null;
    rec.server = 'unknown';
    rec.mcpReady = false;
    this.logger.warn(
      `account ${rec.id}: bot verification limit hit; not retrying automatically until ${rec.retryAt} (explicit start or configured cooldown required)`
    );
    this.emit('event', {
      kind: 'bot',
      event: 'bot_limited',
      accountId: rec.id,
      message,
      retryAt: rec.retryAt,
      at: nowIso(now),
    });
    this.emit('phase', { accountId: rec.id, phase: 'error', previous: 'login' });
    this.emitChange();
    if (!noKill && rec.child && rec.child.exitCode === null) {
      rec.killReason = 'bot_limited';
      this.terminate(rec, { graceful: false, reason: 'bot_limited' }).catch(() => {});
    }
  }

  async enforceState() {
    const now = Date.now();
    for (const rec of [...this.records.values()]) {
      // Defensive: catch a missed exit event.
      if (rec.child && (rec.child.exitCode !== null || rec.child.signalCode !== null)) {
        this.onExit(rec, rec.child, rec.child.exitCode, rec.child.signalCode);
        continue;
      }
      if (!rec.child) continue;
      if (rec.stopRequested) continue;
      if (!isActivePhase(rec.phase)) {
        if (!rec.killReason) {
          rec.killReason = 'inactive';
          await this.terminate(rec, { graceful: false, reason: 'inactive' }).catch(() => {});
        }
        continue;
      }
      const sinceSpawn = now - rec.spawnedAt;
      if (
        ['launching', 'connecting', 'login', 'register', 'compass'].includes(rec.phase) &&
        sinceSpawn > this.config.startTimeoutMs
      ) {
        this.failAttempt(
          rec,
          'start_timeout',
          `Timed out after ${Math.round(this.config.startTimeoutMs / 1000)}s waiting for the account to reach queue/main (stuck in phase ${rec.phase}).`
        );
        continue;
      }
      if (rec.stateSeen && now - rec.stateLastWriteAt > this.config.stateStaleMs) {
        this.failAttempt(
          rec,
          'state_stale',
          `Bot state file stopped updating for ${Math.round(this.config.stateStaleMs / 1000)}s while in phase ${rec.phase}; restarting the client.`
        );
      }
    }
  }

  failAttempt(rec, killReason, message) {
    rec.phase = 'error';
    rec.since = nowIso();
    rec.lastError = message;
    rec.queuePosition = null;
    rec.server = 'unknown';
    rec.mcpReady = false;
    rec.killReason = killReason;
    this.logger.warn(`account ${rec.id}: ${message}`);
    this.emit('phase', { accountId: rec.id, phase: 'error', previous: rec.phase });
    this.emitChange();
    this.terminate(rec, { graceful: false, reason: killReason }).catch(() => {});
  }

  schedule() {
    if (this.stopping) return;
    const accounts = [...this.records.values()].filter((r) => !r.orphaned);
    const starts = chooseStarts({
      desired: this.desired,
      accounts,
      now: Date.now(),
      limits: this.config.limits,
    });
    for (const id of starts) {
      const rec = this.records.get(id);
      if (!rec) continue;
      this.launch(rec).catch((err) => {
        this.logger.error(`account ${rec.id}: launch failed:`, errorText(err));
        this.onSpawnFailure(rec, err);
      });
    }
  }

  // ---------------------------------------------------------------- launch

  isLaunchCancelled(rec, gen) {
    return (
      this.stopping ||
      rec.launchGen !== gen ||
      rec.phase !== 'launching' ||
      !this.isDesired(rec.id) ||
      rec.orphaned ||
      rec.enabled === false
    );
  }

  async launch(rec) {
    if (this.stopping || rec.orphaned || rec.enabled === false) return;
    if (rec.child && rec.child.exitCode === null) return;
    const now = Date.now();
    rec.launchGen = (rec.launchGen || 0) + 1;
    const gen = rec.launchGen;
    const prev = rec.phase;
    rec.phase = 'launching';
    rec.since = nowIso(now);
    rec.spawnedAt = now;
    rec.stateSeen = false;
    rec.stateLastWriteAt = now;
    rec.stateMtimeMs = 0;
    rec.stateData = null;
    rec.queuePosition = null;
    rec.server = 'unknown';
    rec.lastError = null;
    rec.sawRegisterPrompt = false;
    rec.stopRequested = false;
    rec.killReason = null;
    rec.mcpReady = false;
    rec.mcp = null;
    rec.mcpToken = randomToken(24);
    this.redactor.add(rec.mcpToken);
    rec.logStream = null;
    this.emit('phase', { accountId: rec.id, phase: 'launching', previous: prev });
    this.emitChange();

    if (!fs.existsSync(this.config.mccExe)) {
      this.onSpawnFailure(rec, new Error(`MCC executable not found: ${this.config.mccExe}`), 'mcc_exe_missing');
      return;
    }

    const { dir, configFile, stateFile, pidFile, logFile } = rec.paths;
    await ensureDir(dir);
    await ensureDir(this.config.logDir);
    if (this.isLaunchCancelled(rec, gen)) return;
    await fsp.rm(stateFile, { force: true }).catch(() => {});
    await fsp.rm(pidFile, { force: true }).catch(() => {});
    const toml = generateMccConfig({
      config: this.config,
      account: rec,
      mcpPort: rec.port,
      stateFile,
      instanceDir: dir,
    });
    await atomicWriteFile(configFile, toml);
    if (this.isLaunchCancelled(rec, gen)) {
      // stop() raced with the config write; do not leave a password file behind.
      await fsp.rm(configFile, { force: true }).catch(() => {});
      return;
    }
    const cmd = buildMccCommand(this.config, configFile);

    let logStream;
    try {
      logStream = fs.createWriteStream(logFile, { flags: 'w' });
      logStream.on('error', () => {});
      logStream.write(
        `${this.redactor.redactString(`# ai2b2t runner: account=${rec.id} port=${rec.port} started=${nowIso(now)}`)}\n`
      );
    } catch (err) {
      this.onSpawnFailure(rec, err);
      return;
    }
    rec.logStream = logStream;

    let child;
    try {
      child = spawn(cmd.command, cmd.args, {
        cwd: dir,
        env: this.buildEnv(rec),
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err) {
      this.onSpawnFailure(rec, err);
      return;
    }
    rec.child = child;
    rec.pid = child.pid ?? null;
    const onData = (chunk) => {
      try {
        logStream.write(this.redactor.redactString(String(chunk)));
      } catch {
        // ignore
      }
    };
    if (child.stdout) child.stdout.on('data', onData);
    if (child.stderr) child.stderr.on('data', onData);
    child.on('error', (err) => {
      try {
        logStream.write(this.redactor.redactString(`\n[runner] spawn error: ${errorText(err)}\n`));
      } catch {
        // ignore
      }
      this.onExit(rec, child, null, null, err);
    });
    child.on('exit', (code, signal) => this.onExit(rec, child, code, signal));
    try {
      await atomicWriteJson(pidFile, {
        pid: child.pid,
        accountId: rec.id,
        startedAt: nowIso(now),
        exe: cmd.command,
        port: rec.port,
      });
    } catch (err) {
      this.logger.debug(`pid file write failed for ${rec.id}:`, errorText(err));
    }
    this.logger.info(`account ${rec.id}: spawned MCC pid=${child.pid} port=${rec.port} config=${configFile}`);
    this.emit('event', { kind: 'bot', event: 'spawned', accountId: rec.id, pid: child.pid, port: rec.port, at: nowIso(now) });
    this.emitChange();
  }

  buildEnv(rec) {
    const env = { ...process.env, ...(this.config.mccEnv || {}) };
    // Never leak another account's token; each MCC gets its own.
    env.MCC_MCP_AUTH_TOKEN = rec.mcpToken;
    // Always-on AntiHunger (Meteor-style onGround/sprint spoof for 2b2t.xin).
    if (env.MCC_NO_HUNGER === undefined) env.MCC_NO_HUNGER = '1';
    return env;
  }

  onSpawnFailure(rec, err, code = 'spawn_failed') {
    const message = `${code === 'mcc_exe_missing' ? '' : 'Failed to launch MCC: '}${errorText(err)}`;
    rec.phase = 'error';
    rec.since = nowIso();
    rec.lastError = message;
    rec.queuePosition = null;
    rec.server = 'unknown';
    rec.mcpReady = false;
    rec.child = null;
    rec.pid = null;
    this.endLog(rec);
    this.logger.error(`account ${rec.id}: ${message}`);
    this.emit('phase', { accountId: rec.id, phase: 'error', previous: 'launching' });
    this.emit('event', { kind: 'bot', event: 'spawn_failed', accountId: rec.id, message: truncate(message, 300), at: nowIso() });
    if (this.isDesired(rec.id) && rec.autoRetry !== false) {
      rec.attempts = Math.min(99, rec.attempts + 1);
      rec.retryAt = nowIso(Date.now() + nextRetryDelay(rec.attempts, this.config.retry));
    }
    this.emitChange();
  }

  endLog(rec) {
    if (rec.logStream) {
      try {
        rec.logStream.end();
      } catch {
        // ignore
      }
      rec.logStream = null;
    }
  }

  onExit(rec, child, code, signal, spawnError) {
    if (rec.child !== child) return;
    rec.child = null;
    rec.pid = null;
    rec.mcpReady = false;
    this.dropMcp(rec);
    this.endLog(rec);
    const now = Date.now();

    // Pick up the last state write, if any.
    let finalState = null;
    try {
      finalState = readJsonFileSync(rec.paths.stateFile);
      if (finalState && typeof finalState === 'object') rec.stateData = finalState;
    } catch {
      // ignore
    }
    const state = rec.stateData || {};
    const statePhase = state.phase ? String(state.phase) : null;
    const stateErr = typeof state.lastError === 'string' && state.lastError.trim() ? state.lastError.trim() : null;
    const killReason = rec.killReason;
    rec.killReason = null;
    const stopRequested = rec.stopRequested;
    rec.stopRequested = false;
    const prevPhase = rec.phase;

    let phase;
    let lastError = rec.lastError;

    if (spawnError) {
      phase = 'error';
      lastError = `Failed to launch MCC: ${errorText(spawnError)}`;
    } else if (killReason === 'bot_limited') {
      phase = 'error';
      lastError = rec.lastError || stateErr || 'bot verification limit';
    } else if (killReason === 'start_timeout' || killReason === 'state_stale') {
      phase = 'error';
      lastError = rec.lastError || `MCC exited (${killReason})`;
    } else if (stopRequested) {
      phase = 'stopped';
      lastError = null;
    } else if (stateErr && isBotLimitMessage(stateErr)) {
      phase = 'error';
      lastError = stateErr;
    } else if (statePhase === 'error') {
      phase = 'error';
      lastError = stateErr || rec.lastError || `MCC exited with code ${code ?? 'unknown'}`;
    } else if (statePhase === 'disconnected') {
      phase = 'disconnected';
      lastError = stateErr || `MCC disconnected (exit code ${code ?? 'unknown'})`;
    } else if (rec.phase === 'error' || rec.phase === 'disconnected') {
      phase = rec.phase;
      lastError = rec.lastError || stateErr || `MCC exited with code ${code ?? 'unknown'}`;
    } else if (rec.phase === 'main') {
      phase = 'disconnected';
      lastError = stateErr || `MCC exited (code ${code ?? 'unknown'}${signal ? `, signal ${signal}` : ''})`;
    } else {
      phase = 'error';
      lastError =
        stateErr ||
        rec.lastError ||
        `MCC exited before reaching main (code ${code ?? 'unknown'}${signal ? `, signal ${signal}` : ''})`;
    }

    if (phase === 'error' && lastError && isBotLimitMessage(lastError)) {
      // onExit must not re-kill (child is gone); mark blocked and stop auto retry.
      rec.phase = 'error';
      rec.since = nowIso(now);
      rec.lastError = lastError;
      rec.queuePosition = null;
      rec.server = 'unknown';
      rec.blockedUntil = now + Math.max(0, Number(this.config.botLimitCooldownMs) || 0);
      rec.autoRetry = false;
      rec.retryAt = nowIso(rec.blockedUntil);
      this.logger.warn(`account ${rec.id}: bot verification limit hit; auto-retry blocked until ${rec.retryAt}`);
      this.emit('event', {
        kind: 'bot',
        event: 'bot_limited',
        accountId: rec.id,
        message: lastError,
        retryAt: rec.retryAt,
        at: nowIso(now),
      });
      this.emit('phase', { accountId: rec.id, phase: 'error', previous: prevPhase });
      this.cleanupInstanceFiles(rec);
      if (rec.orphaned) this.records.delete(rec.id);
      this.emitChange();
      return;
    }

    rec.phase = phase;
    rec.since = nowIso(now);
    rec.lastError = lastError;
    rec.queuePosition = null;
    rec.server = 'unknown';

    if (phase === 'stopped') {
      rec.attempts = 0;
      rec.retryAt = null;
      if (this.isDesired(rec.id) && rec.enabled !== false) {
        // start was requested again while the process was stopping
        rec.autoRetry = true;
        rec.retryAt = rec.blockedUntil && rec.blockedUntil > now ? nowIso(rec.blockedUntil) : nowIso(now);
      }
    } else if (this.isDesired(rec.id) && rec.enabled !== false) {
      if (rec.autoRetry !== false) {
        rec.attempts = Math.min(99, rec.attempts + 1);
        rec.retryAt = nowIso(now + nextRetryDelay(rec.attempts, this.config.retry));
      }
    } else {
      rec.retryAt = null;
    }

    this.logger.warn(
      `account ${rec.id}: MCC exited (code=${code ?? 'none'}${signal ? `, signal=${signal}` : ''}) -> phase=${phase}` +
        (lastError ? `: ${truncate(lastError, 160)}` : '') +
        (rec.retryAt ? `; retryAt=${rec.retryAt}` : '')
    );
    this.emit('phase', { accountId: rec.id, phase, previous: prevPhase });
    this.emit('event', {
      kind: 'bot',
      event: 'exited',
      accountId: rec.id,
      phase,
      code: code ?? null,
      error: lastError ? truncate(lastError, 300) : null,
      retryAt: rec.retryAt,
      at: nowIso(now),
    });
    this.cleanupInstanceFiles(rec);
    if (rec.orphaned) this.records.delete(rec.id);
    this.emitChange();
  }

  cleanupInstanceFiles(rec) {
    const { configFile, stateFile, pidFile } = rec.paths;
    Promise.allSettled([fsp.rm(configFile, { force: true }), fsp.rm(stateFile, { force: true }), fsp.rm(pidFile, { force: true })]).catch(
      () => {}
    );
    if (rec.mcpToken) {
      // Keep redaction for already-buffered log writes, but stop growing the set.
      this.redactor.remove(rec.mcpToken);
      rec.mcpToken = null;
    }
  }

  // ---------------------------------------------------------------- MCP

  ensureMcp(rec) {
    if (rec.mcp) return rec.mcp;
    rec.mcp = new McpClient({
      port: rec.port,
      token: rec.mcpToken || '',
      timeoutMs: this.config.mcp.callTimeoutMs,
      connectTimeoutMs: this.config.mcp.connectTimeoutMs,
      path: '/mcp',
      log: (...a) => this.logger.debug(`mcp[${rec.id}]`, ...a),
    });
    return rec.mcp;
  }

  dropMcp(rec) {
    if (rec.mcp) {
      const client = rec.mcp;
      rec.mcp = null;
      Promise.resolve()
        .then(() => client.close?.())
        .catch(() => {});
    }
  }

  /** Call an MCC MCP tool for an account. Returns {data, message} or throws RpcError. */
  async callTool(rec, tool, args = {}, { signal, timeoutMs } = {}) {
    const client = this.ensureMcp(rec);
    const effectiveTimeout = Math.max(1000, Number(timeoutMs) || this.config.mcp.callTimeoutMs);
    let onAbort;
    let abortPromise;
    if (signal) {
      if (signal.aborted) throw new CancelledError();
      abortPromise = new Promise((_, reject) => {
        onAbort = () => reject(new CancelledError());
        signal.addEventListener('abort', onAbort, { once: true });
      });
    }
    try {
      const call = client.callTool(tool, args, { timeoutMs: effectiveTimeout, signal });
      const res = abortPromise ? await Promise.race([call, abortPromise]) : await call;
      rec.mcpReady = true;
      return res;
    } catch (err) {
      if (isCancelled(err)) throw new CancelledError();
      if (err && err.code && !String(err.code).startsWith('mcc_')) rec.mcpReady = false;
      throw this.mapMcpError(err, rec, tool);
    } finally {
      if (signal && onAbort) signal.removeEventListener('abort', onAbort);
    }
  }

  mapMcpError(err, rec, tool) {
    if (err instanceof RpcError) return err;
    const code = err && err.code ? String(err.code) : 'mcp_unavailable';
    const endpoint = `http://127.0.0.1:${rec.port}/mcp`;
    const base = err && err.message ? String(err.message) : String(err);
    if (code === 'mcp_unavailable') {
      return fail(
        'mcp_unavailable',
        `MCC MCP server for account ${rec.id} is not reachable at ${endpoint}: ${truncate(base, 200)}.`,
        'The MCP server only starts after MCC joins the server; check observe/state (phase should be main or queue). If it stays down, stop and restart the account.'
      );
    }
    if (code === 'mcp_unauthorized') {
      return fail('mcp_unauthorized', `MCC MCP server rejected the runner token for account ${rec.id}.`, 'Stop and restart the account.');
    }
    if (code === 'mcp_timeout') {
      return fail(
        'mcp_timeout',
        `MCC tool ${tool} timed out for account ${rec.id}: ${truncate(base, 200)}.`,
        'The tool may still be running in MCC; observe first, or use a smaller timeout/move.'
      );
    }
    if (code === 'mcp_tool_error' || code === 'mcp_error' || code === 'mcp_protocol_error') {
      return fail('mcp_tool_failed', `MCC tool ${tool} failed for account ${rec.id}: ${truncate(base, 300)}.`);
    }
    if (String(code).startsWith('mcc_') || code === 'unknown_tool') {
      return new RpcError(code, `${tool}: ${truncate(base, 400)}`);
    }
    return new RpcError(code, truncate(base, 400));
  }

  async listTools(rec, { signal } = {}) {
    const client = this.ensureMcp(rec);
    let onAbort;
    let abortPromise;
    if (signal) {
      if (signal.aborted) throw new CancelledError();
      abortPromise = new Promise((_, reject) => {
        onAbort = () => reject(new CancelledError());
        signal.addEventListener('abort', onAbort, { once: true });
      });
    }
    try {
      const call = client.listTools();
      const tools = abortPromise ? await Promise.race([call, abortPromise]) : await call;
      rec.mcpReady = true;
      return tools;
    } catch (err) {
      if (isCancelled(err)) throw new CancelledError();
      throw this.mapMcpError(err, rec, 'tools/list');
    } finally {
      if (signal && onAbort) signal.removeEventListener('abort', onAbort);
    }
  }

  isMcpLikelyAvailable(rec) {
    return !!(rec.child && rec.child.exitCode === null && MAIN_PHASES_FOR_MCP.has(rec.phase));
  }

  /** Update cached player fields from an MCP player state payload. */
  applyPlayerState(rec, data) {
    if (!data || typeof data !== 'object') return;
    const health = num(data.health);
    if (health !== null) rec.health = health;
    const saturation = num(data.saturation);
    if (saturation !== null) rec.saturation = saturation;
    const food = num(data.food);
    if (food !== null) rec.food = food;
    const loc = normalizePosition(data.location || data.position, rec.position?.dimension || 'minecraft:overworld');
    if (loc) rec.position = { ...loc, dimension: data.dimension || loc.dimension || rec.position?.dimension || 'minecraft:overworld' };
    if (data.gamemode !== undefined) rec.gameMode = data.gamemode;
    this.emitChange();
  }

  // ---------------------------------------------------------------- chat guard

  /**
   * Serialize chat/command sends per account and enforce a per-account
   * cooldown plus duplicate suppression. Returns { status: 'sent'|'duplicate'|'cooldown', waitMs? }.
   */
  async acquireChatSlot(rec, text, { signal } = {}) {
    const run = async () => {
      const now = Date.now();
      const cooldown = Math.max(0, Number(this.config.chatCooldownMs) || 0);
      const dupWindow = Math.max(0, Number(this.config.duplicateChatWindowMs) || 0);
      if (rec.lastChat === text && now - rec.lastChatAt < dupWindow) {
        return { status: 'duplicate', lastAt: rec.lastChatAt, windowMs: dupWindow };
      }
      const wait = rec.lastChatAt + cooldown - now;
      if (wait > 0) await sleep(wait, signal);
      rec.lastChat = text;
      rec.lastChatAt = Date.now();
      return { status: 'sent' };
    };
    // Chain so two concurrent sends for the same account cannot overtake each other.
    const next = rec.chatQueue.then(run, run);
    rec.chatQueue = next.catch(() => {});
    return next;
  }

  addWarning(rec, text) {
    const msg = String(text || '').trim();
    if (!msg) return;
    if (rec.warnings[rec.warnings.length - 1] === msg) return;
    rec.warnings.push(msg);
    if (rec.warnings.length > 5) rec.warnings.splice(0, rec.warnings.length - 5);
    this.emitChange();
  }

  scanChatForWarnings(rec, entries) {
    if (!Array.isArray(entries)) return;
    for (const entry of entries) {
      const text = typeof entry === 'string' ? entry : entry?.text || entry?.message || '';
      if (isChatWarningMessage(text)) this.addWarning(rec, truncate(String(text), 160));
    }
  }

  noteChat(rec, text) {
    rec.lastChat = text;
    rec.lastChatAt = Date.now();
  }

  setJobId(accountId, jobId) {
    const rec = this.records.get(accountId);
    if (rec) rec.jobId = jobId || null;
  }

  // ---------------------------------------------------------------- snapshot

  slots() {
    return computeSlots(this.snapshotAccounts(), this.config.limits);
  }

  snapshotAccounts() {
    const out = [];
    for (const acc of this.catalog) {
      const rec = this.records.get(acc.id);
      if (!rec) continue;
      out.push(this.publicRecord(rec));
    }
    return out;
  }

  publicRecord(rec) {
    const now = Date.now();
    const running = !!(rec.child && rec.child.exitCode === null);
    const out = {
      id: rec.id,
      name: rec.name,
      role: rec.role,
      phase: rec.phase,
      running,
      pid: running ? rec.child?.pid ?? null : null,
      since: rec.since,
      server: rec.server || 'unknown',
      queuePosition: rec.phase === 'queue' ? rec.queuePosition ?? null : null,
      position: rec.position || null,
      health: rec.health ?? null,
      food: rec.food ?? null,
      mcpPort: running ? rec.port : null,
      lastError: rec.lastError ?? null,
      registered: !!rec.registered,
      jobId: rec.jobId ?? null,
    };
    if (!running && rec.retryAt && (rec.autoRetry === false || rec.phase === 'error' || rec.phase === 'disconnected')) {
      out.retryAt = rec.retryAt;
    }
    if (rec.autoRetry === false && rec.blockedUntil > now) out.autoRetry = false;
    if (rec.warnings.length) out.warnings = rec.warnings.slice(-3);
    return out;
  }

  // ---------------------------------------------------------------- termination

  async terminate(rec, { graceful = false, reason = 'stop', waitMs } = {}) {
    const child = rec.child;
    if (!child || child.exitCode !== null) return true;
    rec.killReason = reason;
    if (graceful && rec.mcpReady && rec.mcp) {
      // Best effort: ask MCC to exit cleanly before killing it.
      try {
        await Promise.race([
          rec.mcp.callTool('mcc_quit_client', {}, { timeoutMs: 900 }),
          sleep(900),
        ]);
      } catch {
        // ignore; we kill below
      }
      if (await this.waitForExit(rec, child, Math.min(waitMs ?? this.config.stopGraceMs, 1200))) return true;
    }
    await this.killTree(rec, child);
    const exited = await this.waitForExit(rec, child, waitMs ?? Math.max(this.config.stopGraceMs, 1500));
    if (!exited) {
      try {
        process.kill(child.pid, 'SIGKILL');
      } catch {
        // ignore
      }
      return this.waitForExit(rec, child, 1200);
    }
    return true;
  }

  waitForExit(rec, child, ms) {
    if (rec.child !== child) return Promise.resolve(true);
    if (!child || child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true);
    return new Promise((resolve) => {
      let done = false;
      const finish = (ok) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        child.removeListener('exit', onDone);
        child.removeListener('close', onDone);
        resolve(ok);
      };
      const onDone = () => finish(true);
      const timer = setTimeout(() => finish(rec.child !== child || child.exitCode !== null), ms);
      child.once('exit', onDone);
      child.once('close', onDone);
    });
  }

  async killTree(rec, child = rec.child) {
    if (!child || child.exitCode !== null) return;
    const pid = child.pid;
    if (!pid) return;
    if (process.platform === 'win32') {
      await new Promise((resolve) => {
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          resolve();
        };
        const timer = setTimeout(finish, 4000);
        try {
          const p = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
          p.on('exit', finish);
          p.on('error', finish);
        } catch {
          finish();
        }
      });
      if (child.exitCode === null) {
        try {
          child.kill();
        } catch {
          // ignore
        }
      }
    } else {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // ignore
      }
    }
  }

  async killPid(pid) {
    if (process.platform === 'win32') {
      await new Promise((resolve) => {
        const p = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
        p.on('exit', () => resolve());
        p.on('error', () => resolve());
        setTimeout(resolve, 4000);
      });
    } else {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // ignore
      }
    }
  }

  emitChange() {
    this.emit('change');
  }
}

export { isActivePhase };
