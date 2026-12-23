// Runner configuration loading and account catalog helpers.
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { RpcError } from './errors.js';
import { readJsonFile } from './util.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const RUNNER_DIR = path.resolve(__dirname, '..');
export const PROJECT_DIR = path.resolve(RUNNER_DIR, '..');
export const RUNNER_VERSION = '1.0.0';

export const DEFAULTS = {
  hubUrl: 'http://127.0.0.1:8791',
  // Optional explicit WebSocket URL and ordered fallbacks (e.g. a direct-IP
  // endpoint when the local DNS/proxy path cannot upgrade). The token is
  // appended by the client, so these URLs should not include it.
  wsUrl: '',
  wsFallbackUrls: [],
  hubFallbackUrls: [],
  name: 'my-pc',
  mccExe: path.join(PROJECT_DIR, 'build', 'mcc-win-x64', 'MinecraftClient.exe'),
  dataDir: path.join(PROJECT_DIR, 'config'),
  logDir: path.join(PROJECT_DIR, 'logs', 'runner'),
  secretsFile: path.join(PROJECT_DIR, '.secrets', 'hub.json'),
  server: { host: '2b2t.xin', port: 25565 },
  limits: { maxLogin: 1, maxMain: 2 },
  mcpPorts: { primary: 34100, owner: 34101, alt: 34102 },
  mcpPortBase: 34100,
  startTimeoutMs: 180000,
  stateStaleMs: 30000,
  disconnectedGraceMs: 1500,
  statePollMs: 250,
  retry: { initialMs: 5000, maxMs: 60000 },
  botLimitCooldownMs: 300000,
  chatCooldownMs: 1500,
  duplicateChatWindowMs: 10000,
  stopGraceMs: 2500,
  stateIntervalMs: 2500,
  accountsRefreshMs: 45000,
  mcp: { callTimeoutMs: 150000, connectTimeoutMs: 15000 },
  accounts: [],
  mccExtraArgsBefore: [],
  mccEnv: {},
  cleanupStaleOnStart: true,
  logLevel: 'info',
  wsRetry: { initialMs: 1000, maxMs: 30000 },
  wsConnectTimeoutMs: 15000,
  replacedReconnectMs: 30000,
  exitOnReplaced: true,
};

export function defaultConfigPath() {
  return process.env.AI2B2T_RUNNER_CONFIG || path.join(PROJECT_DIR, 'config', 'runner.json');
}

function normalizeRel(p, baseDir) {
  if (!p) return p;
  if (path.isAbsolute(p)) return path.normalize(p);
  return path.resolve(baseDir, p);
}

function normalizeAccount(raw, { requirePassword = false } = {}) {
  if (!raw || typeof raw !== 'object') return null;
  const id = String(raw.id ?? '').trim();
  const name = String(raw.name ?? '').trim();
  if (!id || !name) return null;
  const password = raw.password == null ? '' : String(raw.password);
  if (requirePassword && !password) return null;
  return {
    id,
    name,
    password,
    role: String(raw.role || 'alt'),
    enabled: raw.enabled !== false,
    autoRegister: raw.autoRegister !== false,
    note: raw.note == null ? '' : String(raw.note),
  };
}

export function normalizeAccounts(list, opts = {}) {
  const out = [];
  const seen = new Set();
  for (const raw of Array.isArray(list) ? list : []) {
    const acc = normalizeAccount(raw, opts);
    if (!acc || seen.has(acc.id)) continue;
    seen.add(acc.id);
    out.push(acc);
  }
  return out;
}

/**
 * Load config/runner.json, apply env overrides, resolve paths and defaults.
 */
export async function loadConfig({ configPath } = {}) {
  const file = path.resolve(configPath || defaultConfigPath());
  const configDir = path.dirname(file);
  let raw;
  try {
    raw = await readJsonFile(file, { allowMissing: false });
  } catch (err) {
    throw new Error(`Cannot load runner config ${file}: ${err.message}`);
  }
  if (!raw || typeof raw !== 'object') throw new Error(`Runner config ${file} is empty or not an object`);

  const env = process.env;
  const merged = { ...DEFAULTS, ...raw };
  if (env.AI2B2T_HUB_URL) merged.hubUrl = env.AI2B2T_HUB_URL;
  if (env.AI2B2T_WS_URL) merged.wsUrl = env.AI2B2T_WS_URL;
  if (env.AI2B2T_WS_FALLBACK_URLS) {
    merged.wsFallbackUrls = env.AI2B2T_WS_FALLBACK_URLS.split(',').map((s) => s.trim()).filter(Boolean);
  }
  if (env.AI2B2T_HUB_FALLBACK_URLS) {
    merged.hubFallbackUrls = env.AI2B2T_HUB_FALLBACK_URLS.split(',').map((s) => s.trim()).filter(Boolean);
  }
  if (env.AI2B2T_RUNNER_TOKEN) merged.runnerToken = env.AI2B2T_RUNNER_TOKEN;
  if (env.AI2B2T_NAME) merged.name = env.AI2B2T_NAME;
  if (env.AI2B2T_MCC_EXE) merged.mccExe = env.AI2B2T_MCC_EXE;
  if (env.AI2B2T_DATA_DIR) merged.dataDir = env.AI2B2T_DATA_DIR;
  if (env.AI2B2T_LOG_DIR) merged.logDir = env.AI2B2T_LOG_DIR;
  if (env.AI2B2T_SECRETS_FILE) merged.secretsFile = env.AI2B2T_SECRETS_FILE;

  merged.server = { ...DEFAULTS.server, ...(raw.server || {}) };
  merged.limits = { ...DEFAULTS.limits, ...(raw.limits || {}) };
  merged.retry = { ...DEFAULTS.retry, ...(raw.retry || {}) };
  merged.mcp = { ...DEFAULTS.mcp, ...(raw.mcp || {}) };
  merged.mcpPorts = { ...DEFAULTS.mcpPorts, ...(raw.mcpPorts || {}) };

  if (!merged.runnerToken) throw new Error(`runnerToken is missing in ${file}`);
  if (!merged.hubUrl) throw new Error(`hubUrl is missing in ${file}`);

  merged.limits.maxLogin = Math.max(1, Number(merged.limits.maxLogin) || 1);
  merged.limits.maxMain = Math.max(1, Number(merged.limits.maxMain) || 2);
  for (const key of [
    'startTimeoutMs',
    'stateStaleMs',
    'disconnectedGraceMs',
    'statePollMs',
    'botLimitCooldownMs',
    'chatCooldownMs',
    'duplicateChatWindowMs',
    'stopGraceMs',
    'stateIntervalMs',
    'accountsRefreshMs',
  ]) {
    const n = Number(merged[key]);
    merged[key] = Number.isFinite(n) && n >= 0 ? n : DEFAULTS[key];
  }
  merged.retry.initialMs = Math.max(0, Number(merged.retry.initialMs) || 0);
  merged.retry.maxMs = Math.max(merged.retry.initialMs, Number(merged.retry.maxMs) || DEFAULTS.retry.maxMs);
  merged.mcp.callTimeoutMs = Math.max(1000, Number(merged.mcp.callTimeoutMs) || DEFAULTS.mcp.callTimeoutMs);
  merged.mcp.connectTimeoutMs = Math.max(100, Number(merged.mcp.connectTimeoutMs) || DEFAULTS.mcp.connectTimeoutMs);

  merged.configPath = file;
  merged.configDir = configDir;
  merged.runnerDir = RUNNER_DIR;
  merged.projectDir = PROJECT_DIR;
  merged.dataDir = normalizeRel(merged.dataDir, configDir);
  merged.logDir = normalizeRel(merged.logDir, configDir);
  merged.secretsFile = normalizeRel(merged.secretsFile, configDir);
  merged.mccExe = normalizeRel(merged.mccExe, configDir);
  merged.instancesDir = path.join(merged.dataDir, 'instances');
  merged.version = RUNNER_VERSION;
  merged.accounts = normalizeAccounts(raw.accounts);
  merged.mccExtraArgsBefore = Array.isArray(raw.mccExtraArgsBefore) ? raw.mccExtraArgsBefore.map(String) : [];
  merged.mccEnv = raw.mccEnv && typeof raw.mccEnv === 'object' ? raw.mccEnv : {};
  merged.chat = { ...(raw.chat || {}) };
  return merged;
}

function trimSlash(url) {
  return String(url || '').replace(/\/+$/, '');
}

/** Build the ordered REST base URLs (primary hubUrl, then fallbacks). */
export function buildHubCandidates(config) {
  const list = [config.hubUrl, ...(config.hubFallbackUrls || [])]
    .filter(Boolean)
    .map((u) => trimSlash(u));
  return [...new Set(list)];
}

/** Derive a WebSocket URL from an HTTP(S) hub base URL. */
export function deriveWsUrl(hubUrl) {
  const u = new URL(trimSlash(hubUrl));
  u.protocol = u.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${u.protocol}//${u.host}${u.pathname.replace(/\/+$/, '')}/ws/runner`;
}

/**
 * Ordered WebSocket endpoints to try: explicit wsUrl (or derived from
 * hubUrl), then wsFallbackUrls. The token is appended separately.
 */
export function buildWsCandidates(config) {
  const primary = config.wsUrl ? String(config.wsUrl) : deriveWsUrl(config.hubUrl);
  const list = [primary, ...(config.wsFallbackUrls || [])]
    .filter(Boolean)
    .map((u) => String(u).trim());
  return [...new Set(list)];
}

/** Append the runner token query parameter (unless already present). */
export function withRunnerToken(wsUrl, token) {
  const u = new URL(wsUrl);
  if (!u.searchParams.has('token')) u.searchParams.set('token', token);
  return u.toString();
}

/**
 * Read accounts from the local secrets file. Used only as a bootstrap fallback
 * when the hub cannot be reached (or before the hub has been seeded).
 */
export async function loadSecretsAccounts(config) {
  try {
    const raw = await readJsonFile(config.secretsFile);
    if (!raw) return [];
    return normalizeAccounts(raw.accounts, { requirePassword: true });
  } catch {
    return [];
  }
}

/**
 * Compute the MCP port for an account. Explicit mapping wins; otherwise a
 * stable base+index allocation. Unknown/extra accounts get the next free port.
 */
export function buildPortMap(config, accounts) {
  const ports = new Map();
  const used = new Set();
  const explicit = config.mcpPorts || {};
  for (const [id, port] of Object.entries(explicit)) {
    const n = Number(port);
    if (Number.isInteger(n) && n >= 1 && n <= 65535) {
      ports.set(id, n);
      used.add(n);
    }
  }
  let next = Number(config.mcpPortBase) || 34100;
  for (const acc of accounts) {
    if (ports.has(acc.id)) continue;
    while (used.has(next)) next++;
    ports.set(acc.id, next);
    used.add(next);
    next++;
  }
  return ports;
}

export function resolveMccPort(config, accounts, accountId) {
  return buildPortMap(config, accounts).get(accountId) || Number(config.mcpPortBase) || 34100;
}

export function publicAccount(acc) {
  return {
    id: acc.id,
    name: acc.name,
    role: acc.role,
    enabled: acc.enabled !== false,
    autoRegister: acc.autoRegister !== false,
    note: acc.note || '',
  };
}

export function requireTargetAccount(catalog, target) {
  const t = String(target ?? '').trim();
  if (!t) throw new RpcError('bad_request', 'Empty account target');
  const matches = catalog.filter(
    (a) => a.id === t || a.role === t || a.name === t || a.id.toLowerCase() === t.toLowerCase() || a.name.toLowerCase() === t.toLowerCase()
  );
  if (!matches.length) {
    const known = catalog.map((a) => `${a.id}(${a.role}:${a.name})`).join(', ') || 'none';
    throw new RpcError('account_not_found', `Unknown account target "${t}". Known accounts: ${known}`);
  }
  if (matches.length > 1) {
    // Prefer exact id, then exact role, then first.
    const exact = matches.find((a) => a.id === t) || matches.find((a) => a.role === t);
    if (exact) return exact;
  }
  return matches[0];
}

export function resolveMcpPort(config, catalog, accountId) {
  const known = catalog || [];
  const map = buildPortMap(config, known);
  if (map.has(accountId)) return map.get(accountId);
  const next = Math.max(Number(config.mcpPortBase) || 34100, ...map.values(), 0) + 1;
  return next;
}

export { fsp };
