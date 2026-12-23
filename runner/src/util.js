// Small shared utilities: time, files, redaction, sleep with abort support.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { CancelledError } from './errors.js';

export function nowIso(now = Date.now()) {
  return new Date(now).toISOString();
}

export function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) {
      reject(new CancelledError());
      return;
    }
    const timer = setTimeout(() => {
      cleanup();
      resolve();
    }, Math.max(0, Number(ms) || 0));
    const onAbort = () => {
      cleanup();
      reject(new CancelledError());
    };
    function cleanup() {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
    }
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
  });
}

export function randomToken(bytes = 24) {
  return crypto.randomBytes(bytes).toString('hex');
}

export function shortId(prefix = 'job') {
  return `${prefix}_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
}

export function clamp(value, min, max) {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, value));
}

export function truncate(text, max = 2000) {
  const s = typeof text === 'string' ? text : String(text ?? '');
  if (s.length <= max) return s;
  return `${s.slice(0, max - 1)}…`;
}

export async function ensureDir(dir) {
  await fsp.mkdir(dir, { recursive: true });
}

export async function atomicWriteFile(file, data) {
  await ensureDir(path.dirname(file));
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  await fsp.writeFile(tmp, data);
  try {
    await fsp.rename(tmp, file);
  } catch (err) {
    // Windows can transiently refuse a rename while another process has the
    // destination open (e.g. a reader). Retry a few times, then clean up.
    let lastErr = err;
    for (let i = 0; i < 4; i++) {
      await sleep(25 * (i + 1));
      try {
        await fsp.rename(tmp, file);
        return;
      } catch (e) {
        lastErr = e;
      }
    }
    await fsp.rm(tmp, { force: true }).catch(() => {});
    throw lastErr;
  }
}

export async function atomicWriteJson(file, value) {
  await atomicWriteFile(file, `${JSON.stringify(value, null, 2)}\n`);
}

export async function readJsonFile(file, { allowMissing = true } = {}) {
  try {
    const text = await fsp.readFile(file, 'utf8');
    if (!text.trim()) return null;
    return JSON.parse(text);
  } catch (err) {
    if (allowMissing && err && err.code === 'ENOENT') return null;
    throw err;
  }
}

export function readJsonFileSync(file, { allowMissing = true } = {}) {
  try {
    const text = fs.readFileSync(file, 'utf8');
    if (!text.trim()) return null;
    return JSON.parse(text);
  } catch (err) {
    if (allowMissing && err && err.code === 'ENOENT') return null;
    throw err;
  }
}

export function deepEqual(a, b) {
  if (a === b) return true;
  if (typeof a !== typeof b) return false;
  if (a === null || b === null) return false;
  if (typeof a !== 'object') return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) {
    if (a.length !== b.length) return false;
    return a.every((v, i) => deepEqual(v, b[i]));
  }
  const ak = Object.keys(a);
  const bk = Object.keys(b);
  if (ak.length !== bk.length) return false;
  return ak.every((k) => Object.prototype.hasOwnProperty.call(b, k) && deepEqual(a[k], b[k]));
}

/** Stable JSON stringify (sorted keys) for hashing/comparison. */
export function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((v) => stableStringify(v)).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(',')}}`;
}

const SECRET_KEYS = /^(password|passwd|token|runnerToken|agentToken|stateKey|authToken|mcpToken|secret|authorization|cookie)$/i;

/**
 * Collect values that must never be written to logs or state.
 */
export class Redactor {
  constructor(values = []) {
    this.values = new Set();
    for (const v of values) this.add(v);
  }
  add(value) {
    if (typeof value === 'string' && value.length >= 4) this.values.add(value);
  }
  remove(value) {
    this.values.delete(value);
  }
  redactString(text) {
    let out = String(text ?? '');
    for (const secret of this.values) {
      if (!secret) continue;
      if (out.includes(secret)) out = out.split(secret).join('***');
    }
    return out;
  }
  redactValue(value, depth = 0) {
    if (depth > 8) return '[deep]';
    if (value === null || value === undefined) return value;
    if (typeof value === 'string') return this.redactString(value);
    if (typeof value !== 'object') return value;
    if (Array.isArray(value)) return value.map((v) => this.redactValue(v, depth + 1));
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (SECRET_KEYS.test(k)) out[k] = '***';
      else out[k] = this.redactValue(v, depth + 1);
    }
    return out;
  }
}

function formatArg(arg) {
  if (arg === undefined) return '';
  if (arg instanceof Error) return arg.message;
  if (typeof arg === 'string') return arg;
  try {
    return JSON.stringify(arg);
  } catch {
    return String(arg);
  }
}

/**
 * Simple leveled logger with file sink and secret redaction.
 */
export function createLogger({ level = 'info', file = null, redactor = new Redactor(), console: toConsole = true } = {}) {
  const levels = { debug: 10, info: 20, warn: 30, error: 40 };
  const threshold = levels[level] ?? levels.info;
  let stream = null;
  if (file) {
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      // Light rotation: keep one previous file when it grows beyond 8 MiB.
      try {
        const st = fs.statSync(file);
        if (st.size > 8 * 1024 * 1024) {
          fs.renameSync(file, `${file}.1`);
        }
      } catch {
        // missing is fine
      }
      stream = fs.createWriteStream(file, { flags: 'a' });
      stream.on('error', () => {});
    } catch {
      stream = null;
    }
  }
  const write = (lvl, args) => {
    if ((levels[lvl] ?? 20) < threshold) return;
    const parts = args.map(formatArg).filter((s) => s !== '');
    const line = redactor.redactString(`${nowIso()} ${lvl.toUpperCase()} ${parts.join(' ')}`);
    if (toConsole) {
      try {
        process.stdout.write(`${line}\n`);
      } catch {
        // ignore
      }
    }
    if (stream) {
      try {
        stream.write(`${line}\n`);
      } catch {
        // ignore
      }
    }
  };
  const logger = {
    level,
    redactor,
    debug: (...a) => write('debug', a),
    info: (...a) => write('info', a),
    warn: (...a) => write('warn', a),
    error: (...a) => write('error', a),
    raw: (lvl, ...a) => write(lvl, a),
    child(prefix) {
      return {
        ...logger,
        debug: (...a) => write('debug', [prefix, ...a]),
        info: (...a) => write('info', [prefix, ...a]),
        warn: (...a) => write('warn', [prefix, ...a]),
        error: (...a) => write('error', [prefix, ...a]),
      };
    },
    close() {
      return new Promise((resolve) => {
        if (!stream) return resolve();
        stream.end(() => resolve());
      });
    },
  };
  return logger;
}

export function errorText(err) {
  if (!err) return '';
  const code = err.code ? `[${err.code}] ` : '';
  return `${code}${err.message || String(err)}`;
}
