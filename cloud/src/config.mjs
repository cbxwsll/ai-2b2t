// Environment/config loading for the ai-2b2t hub.
// Secrets come from the environment (systemd EnvironmentFile, mode 600 on the server).
// Nothing here logs secret values.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { LIMITS, normalizeSeedAccount } from './validate.mjs';

const SRC_DIR = path.dirname(fileURLToPath(import.meta.url));
export const CLOUD_DIR = path.resolve(SRC_DIR, '..');
export const DEFAULT_ROOT_DIR = path.resolve(CLOUD_DIR, '..');

const PACKAGE_JSON = (() => {
  try {
    return JSON.parse(fs.readFileSync(path.join(CLOUD_DIR, 'package.json'), 'utf8'));
  } catch {
    return {};
  }
})();

export const VERSION = typeof PACKAGE_JSON.version === 'string' ? PACKAGE_JSON.version : '1.0.0';
export const SERVICE_NAME = 'ai2b2t-hub';

function envString(env, name, fallback) {
  const raw = env[name];
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
  return String(raw);
}

function envInt(env, name, fallback, { min, max, label = name } = {}) {
  const raw = env[name];
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || !Number.isInteger(value)) {
    throw new Error(`${label} must be an integer (got ${JSON.stringify(String(raw))})`);
  }
  if (min !== undefined && value < min) throw new Error(`${label} must be >= ${min}`);
  if (max !== undefined && value > max) throw new Error(`${label} must be <= ${max}`);
  return value;
}

/**
 * Load and validate configuration from env. Throws Error with a message that
 * never contains a secret value. Does not create directories or touch state.
 */
export function loadConfig(env = process.env) {
  const missing = [];
  const agentToken = envString(env, 'AI2B2T_AGENT_TOKEN', '');
  const runnerToken = envString(env, 'AI2B2T_RUNNER_TOKEN', '');
  const stateKey = envString(env, 'AI2B2T_STATE_KEY', '');
  if (!agentToken) missing.push('AI2B2T_AGENT_TOKEN');
  if (!runnerToken) missing.push('AI2B2T_RUNNER_TOKEN');
  if (!stateKey) missing.push('AI2B2T_STATE_KEY');
  if (missing.length) throw new Error(`missing required environment variable(s): ${missing.join(', ')}`);

  if (agentToken.length < 16) throw new Error('AI2B2T_AGENT_TOKEN is too short (need at least 16 characters)');
  if (runnerToken.length < 16) throw new Error('AI2B2T_RUNNER_TOKEN is too short (need at least 16 characters)');
  if (stateKey.length < 32) throw new Error('AI2B2T_STATE_KEY is too short (need at least 32 characters)');
  if (agentToken === runnerToken) throw new Error('AI2B2T_AGENT_TOKEN and AI2B2T_RUNNER_TOKEN must differ');

  const rootDir = path.resolve(envString(env, 'AI2B2T_ROOT', DEFAULT_ROOT_DIR));
  const host = envString(env, 'AI2B2T_HOST', '127.0.0.1');
  const port = envInt(env, 'AI2B2T_PORT', 8791, { min: 1, max: 65535 });
  const dataDir = path.resolve(envString(env, 'AI2B2T_DATA_DIR', path.join(rootDir, 'data')));
  const logDir = path.resolve(envString(env, 'AI2B2T_LOG_DIR', path.join(rootDir, 'logs')));
  const seedFile = path.resolve(envString(env, 'AI2B2T_SEED_FILE', path.join(rootDir, 'seed.json')));
  const hubName = envString(env, 'AI2B2T_HUB_NAME', SERVICE_NAME);
  const wsIdleTimeoutMs = envInt(env, 'AI2B2T_WS_IDLE_TIMEOUT_MS', LIMITS.wsIdleTimeoutMs, {
    min: 10000,
    max: 3600000,
  });
  const logStdout = envString(env, 'AI2B2T_LOG_STDOUT', '1') !== '0';

  return Object.freeze({
    service: SERVICE_NAME,
    version: VERSION,
    rootDir,
    host,
    port,
    dataDir,
    logDir,
    seedFile,
    hubName,
    agentToken,
    runnerToken,
    stateKey,
    wsIdleTimeoutMs,
    logStdout,
    limits: LIMITS,
  });
}

/**
 * Read the seed file (a copy of .secrets/hub.json, or any {accounts:[...]} JSON).
 * Returns normalized seed accounts; throws on unreadable/invalid file.
 * Individual invalid seed entries are skipped with a warning via onWarn.
 */
export function loadSeedFile(seedFile, onWarn = () => {}) {
  let raw;
  try {
    raw = fs.readFileSync(seedFile, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw new Error(`cannot read seed file: ${err.code || err.message}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('seed file is not valid JSON');
  }
  const list = Array.isArray(parsed) ? parsed : parsed && Array.isArray(parsed.accounts) ? parsed.accounts : null;
  if (!list) throw new Error('seed file must contain an "accounts" array');
  const accounts = [];
  list.forEach((entry, index) => {
    try {
      accounts.push(normalizeSeedAccount(entry, index));
    } catch (err) {
      onWarn({ index, message: err.message });
    }
  });
  return accounts;
}

/** Human-readable summary for `node hub.mjs --check` (contains no secrets). */
export function describeConfig(config, seedAccounts = []) {
  return {
    ok: true,
    service: config.service,
    version: config.version,
    host: config.host,
    port: config.port,
    rootDir: config.rootDir,
    dataDir: config.dataDir,
    logDir: config.logDir,
    seedFile: config.seedFile,
    seedAccounts: seedAccounts.map((a) => ({ id: a.id, role: a.role, enabled: a.enabled, hasPassword: !!a.password })),
    hubName: config.hubName,
    wsIdleTimeoutMs: config.wsIdleTimeoutMs,
  };
}
