// Limits and request-body validation for the ai-2b2t hub.
// All validators throw HttpError(400, 'validation_error', ...) with a safe message.

import { HttpError } from './errors.mjs';

export const LIMITS = Object.freeze({
  bodyBytes: 1024 * 1024, // JSON request bodies <= 1 MiB
  memoryBytes: 200 * 1024, // memory <= 200 KiB total
  planSteps: 200,
  accounts: 50,
  jobs: 100,
  wsMessageBytes: 1024 * 1024,
  goalChars: 2000,
  notesChars: 16000,
  stepTitleChars: 300,
  stepNoteChars: 4000,
  stepIdChars: 64,
  nextStepChars: 1000,
  updatedByChars: 80,
  memoryKeyChars: 128,
  accountIdChars: 40,
  accountNameChars: 64,
  accountNoteChars: 1000,
  passwordChars: 256,
  logMessageChars: 4000,
  logDataBytes: 16 * 1024,
  eventBytes: 8 * 1024,
  events: 50,
  rpcMethodChars: 64,
  rpcDefaultWaitMs: 30000,
  rpcMaxWaitMs: 180000,
  wsIdleTimeoutMs: 120000,
  maxPendingRpc: 90,
});

export const ROLES = Object.freeze(['owner', 'primary', 'alt']);
export const STEP_STATUSES = Object.freeze(['pending', 'in_progress', 'done', 'blocked']);
export const LOG_LEVELS = Object.freeze(['debug', 'info', 'warn', 'error']);
export const FORBIDDEN_MEMORY_KEYS = Object.freeze(['__proto__', 'prototype', 'constructor']);

const CONTROL_RE = /[\u0000-\u001f\u007f]/;
const ACCOUNT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,39}$/;
const RPC_METHOD_RE = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/;

export function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function hasOwn(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

/** True when the key is present and is not undefined/null. */
export function present(obj, key) {
  return hasOwn(obj, key) && obj[key] !== undefined && obj[key] !== null;
}

function fail(message) {
  throw new HttpError(400, 'validation_error', message);
}

function objectField(value, label) {
  if (!isPlainObject(value)) fail(`${label} must be a JSON object`);
  return value;
}

function stringField(value, label, { min = 0, max = 2000, trim = false, allowControl = true } = {}) {
  if (typeof value !== 'string') fail(`${label} must be a string`);
  const out = trim ? value.trim() : value;
  if (out.length < min) fail(`${label} must be at least ${min} character(s)`);
  if (out.length > max) fail(`${label} must be at most ${max} characters`);
  if (!allowControl && CONTROL_RE.test(out)) fail(`${label} must not contain control characters`);
  return out;
}

function boolField(value, label) {
  if (typeof value !== 'boolean') fail(`${label} must be a boolean`);
  return value;
}

function oneOf(value, allowed, label) {
  if (!allowed.includes(value)) fail(`${label} must be one of ${allowed.map((v) => `"${v}"`).join(', ')}`);
  return value;
}

function stepIdField(value, label) {
  if (typeof value !== 'string') fail(`${label} must be a string`);
  if (value.length < 1 || value.length > LIMITS.stepIdChars) {
    fail(`${label} must be 1..${LIMITS.stepIdChars} characters`);
  }
  if (CONTROL_RE.test(value)) fail(`${label} must not contain control characters`);
  return value;
}

// ---------------------------------------------------------------- plan

function parseStep(raw, index) {
  if (!isPlainObject(raw)) fail(`steps[${index}] must be an object`);
  const label = `steps[${index}]`;
  if (!hasOwn(raw, 'id')) fail(`${label}.id is required`);
  const id = stepIdField(raw.id, `${label}.id`);
  if (!hasOwn(raw, 'title')) fail(`${label}.title is required`);
  const title = stringField(raw.title, `${label}.title`, { min: 1, max: LIMITS.stepTitleChars });
  if (title.trim().length === 0) fail(`${label}.title must not be blank`);
  if (!hasOwn(raw, 'status')) fail(`${label}.status is required`);
  const status = oneOf(raw.status, STEP_STATUSES, `${label}.status`);
  const step = { id, title, status };
  if (hasOwn(raw, 'note') && raw.note !== null && raw.note !== undefined) {
    step.note = stringField(raw.note, `${label}.note`, { max: LIMITS.stepNoteChars });
  }
  return step;
}

function parseSteps(value) {
  if (!Array.isArray(value)) fail('steps must be an array');
  if (value.length > LIMITS.planSteps) fail(`steps must contain at most ${LIMITS.planSteps} items`);
  const seen = new Set();
  const out = [];
  value.forEach((raw, i) => {
    const step = parseStep(raw, i);
    if (seen.has(step.id)) fail(`steps[${i}].id "${step.id}" is duplicated`);
    seen.add(step.id);
    out.push(step);
  });
  return out;
}

export function parsePlanPatch(body) {
  const src = objectField(body, 'request body');
  const patch = {};
  // Scalar merge fields. Only provided fields change.
  if (hasOwn(src, 'goal')) patch.goal = stringField(src.goal, 'goal', { max: LIMITS.goalChars });
  if (hasOwn(src, 'notes')) patch.notes = stringField(src.notes, 'notes', { max: LIMITS.notesChars });
  if (hasOwn(src, 'nextStep')) {
    patch.nextStep = src.nextStep === null ? null : stringField(src.nextStep, 'nextStep', { max: LIMITS.nextStepChars });
  }
  if (hasOwn(src, 'currentStepId')) {
    patch.currentStepId = src.currentStepId === null ? null : stepIdField(src.currentStepId, 'currentStepId');
  }
  if (present(src, 'updatedBy')) {
    patch.updatedBy = stringField(src.updatedBy, 'updatedBy', {
      min: 1,
      max: LIMITS.updatedByChars,
      trim: true,
      allowControl: false,
    });
  }
  if (hasOwn(src, 'steps')) patch.steps = parseSteps(src.steps);
  return patch;
}

// ---------------------------------------------------------------- memory

function memoryKeyField(key, label) {
  if (typeof key !== 'string') fail(`${label} must be a string`);
  if (key.length < 1 || key.length > LIMITS.memoryKeyChars) {
    fail(`${label} must be 1..${LIMITS.memoryKeyChars} characters`);
  }
  if (CONTROL_RE.test(key)) fail(`${label} must not contain control characters`);
  if (FORBIDDEN_MEMORY_KEYS.includes(key)) fail(`${label} "${key}" is reserved`);
  return key;
}

export function parseMemoryPatch(body) {
  const src = objectField(body, 'request body');
  const patch = {};
  if (hasOwn(src, 'set')) {
    if (!isPlainObject(src.set)) fail('set must be an object mapping memory keys to values');
    const set = Object.create(null);
    for (const key of Object.keys(src.set)) {
      memoryKeyField(key, 'set key');
      set[key] = src.set[key];
    }
    patch.set = set;
  }
  if (hasOwn(src, 'delete')) {
    if (!Array.isArray(src.delete)) fail('delete must be an array of memory keys');
    if (src.delete.length > 1000) fail('delete must contain at most 1000 keys');
    const del = [];
    src.delete.forEach((key, i) => {
      memoryKeyField(key, `delete[${i}]`);
      del.push(key);
    });
    patch.delete = del;
  }
  if (present(src, 'updatedBy')) {
    patch.updatedBy = stringField(src.updatedBy, 'updatedBy', {
      min: 1,
      max: LIMITS.updatedByChars,
      trim: true,
      allowControl: false,
    });
  }
  return patch;
}

// ---------------------------------------------------------------- rpc

export function parseRpcBody(body) {
  const src = objectField(body, 'request body');
  if (typeof src.method !== 'string' || !RPC_METHOD_RE.test(src.method)) {
    fail(`method must be a string matching ${RPC_METHOD_RE} (max ${LIMITS.rpcMethodChars} chars)`);
  }
  let params = {};
  if (src.params !== undefined && src.params !== null) {
    if (!isPlainObject(src.params)) fail('params must be a JSON object');
    params = src.params;
  }
  let waitMs = LIMITS.rpcDefaultWaitMs;
  if (src.waitMs !== undefined && src.waitMs !== null) {
    if (typeof src.waitMs !== 'number' || !Number.isFinite(src.waitMs)) fail('waitMs must be a finite number');
    if (src.waitMs < 0) fail('waitMs must be >= 0');
    waitMs = Math.min(Math.floor(src.waitMs), LIMITS.rpcMaxWaitMs);
  }
  if (src.runner !== undefined && src.runner !== null) {
    if (typeof src.runner !== 'string' || src.runner.length > 100) fail('runner must be a string (max 100 chars)');
    // Single-runner hub: accepted for forward compatibility, not used for routing.
  }
  return { method: src.method, params, waitMs };
}

// ---------------------------------------------------------------- accounts

export function accountIdField(value, label = 'id') {
  if (typeof value !== 'string' || !ACCOUNT_ID_RE.test(value)) {
    fail(`${label} must match ${ACCOUNT_ID_RE} (1-${LIMITS.accountIdChars} chars, letters/digits/_/-)`);
  }
  return value;
}

export function parseAccountUpsert(raw) {
  const src = objectField(raw, 'account');
  const out = {};
  if (present(src, 'id')) out.id = accountIdField(src.id, 'account.id');
  if (present(src, 'role')) out.role = oneOf(src.role, ROLES, 'account.role');
  if (present(src, 'name')) {
    out.name = stringField(src.name, 'account.name', {
      min: 1,
      max: LIMITS.accountNameChars,
      trim: true,
      allowControl: false,
    });
  }
  if (present(src, 'password')) {
    if (typeof src.password !== 'string') fail('account.password must be a string');
    if (src.password.length > LIMITS.passwordChars) {
      fail(`account.password must be at most ${LIMITS.passwordChars} characters`);
    }
    if (CONTROL_RE.test(src.password)) fail('account.password must not contain control characters');
    // An empty password means "not provided": keeps the old one on update,
    // and is rejected as missing when adding a new account.
    if (src.password.length > 0) out.password = src.password;
  }
  if (present(src, 'enabled')) out.enabled = boolField(src.enabled, 'account.enabled');
  if (present(src, 'autoRegister')) out.autoRegister = boolField(src.autoRegister, 'account.autoRegister');
  if (present(src, 'registered')) out.registered = boolField(src.registered, 'account.registered');
  if (hasOwn(src, 'note')) {
    out.note = src.note === null ? '' : stringField(src.note, 'account.note', { max: LIMITS.accountNoteChars });
  }
  return out;
}

export function parseAccountsRequest(body) {
  const src = objectField(body, 'request body');
  if (!hasOwn(src, 'action')) fail('action is required (upsert|delete|list)');
  if (src.action === 'list') return { action: 'list' };
  if (src.action === 'upsert') {
    if (!hasOwn(src, 'account')) fail('account is required when action is "upsert"');
    return { action: 'upsert', account: parseAccountUpsert(src.account) };
  }
  if (src.action === 'delete') {
    if (!hasOwn(src, 'id')) fail('id is required when action is "delete"');
    return { action: 'delete', id: accountIdField(src.id, 'id') };
  }
  return fail('action must be one of "upsert", "delete", "list"');
}

/** Normalize seed accounts (from .secrets/hub.json copied to seed.json). */
export function normalizeSeedAccount(raw, index) {
  const failMsg = (m) => {
    throw new Error(`seed accounts[${index}]: ${m}`);
  };
  if (!isPlainObject(raw)) failMsg('must be an object');
  const role = ROLES.includes(raw.role) ? raw.role : 'alt';
  const id = typeof raw.id === 'string' && ACCOUNT_ID_RE.test(raw.id) ? raw.id : role;
  if (typeof raw.name !== 'string' || raw.name.trim().length === 0) failMsg('name is required');
  if (raw.name.trim().length > LIMITS.accountNameChars) failMsg('name is too long');
  if (typeof raw.password !== 'string' || raw.password.length === 0) failMsg('password is required');
  if (raw.password.length > LIMITS.passwordChars) failMsg('password is too long');
  if (CONTROL_RE.test(raw.name.trim()) || CONTROL_RE.test(raw.password)) failMsg('control characters are not allowed');
  return {
    id,
    name: raw.name.trim(),
    password: raw.password,
    role,
    enabled: typeof raw.enabled === 'boolean' ? raw.enabled : true,
    autoRegister: typeof raw.autoRegister === 'boolean' ? raw.autoRegister : role === 'primary',
    note: typeof raw.note === 'string' ? raw.note.slice(0, LIMITS.accountNoteChars) : '',
  };
}

// ---------------------------------------------------------------- log

export function parseLogBody(body) {
  const src = objectField(body, 'request body');
  if (!hasOwn(src, 'message')) fail('message is required');
  const message = stringField(src.message, 'message', { min: 1, max: LIMITS.logMessageChars });
  let level = 'info';
  if (hasOwn(src, 'level')) {
    if (src.level === null || src.level === undefined) level = 'info';
    else level = oneOf(src.level, LOG_LEVELS, 'level');
  }
  let data;
  if (hasOwn(src, 'data') && src.data !== undefined) {
    let serialized;
    try {
      serialized = JSON.stringify(src.data);
    } catch {
      fail('data must be JSON-serializable');
    }
    if (serialized !== undefined && Buffer.byteLength(serialized) > LIMITS.logDataBytes) {
      fail(`data must be at most ${LIMITS.logDataBytes} bytes when serialized`);
    }
    data = src.data;
  }
  return { level, message, data };
}

// ---------------------------------------------------------------- runner messages

const RUNNER_NAME_MAX = 64;
const RUNNER_HOST_MAX = 128;
const RUNNER_VERSION_MAX = 32;

function cleanText(value, fallback, max) {
  if (typeof value !== 'string') return fallback;
  // Strip control characters; runner identity is log/display only.
  const cleaned = value.replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
  if (!cleaned) return fallback;
  return cleaned.slice(0, max);
}

/** Normalize runner hello metadata; never trusts the runner for anything security-relevant. */
export function normalizeRunnerInfo(raw) {
  const src = isPlainObject(raw) ? raw : {};
  let startedAt = null;
  if (typeof src.startedAt === 'string' && src.startedAt.length <= 40 && !CONTROL_RE.test(src.startedAt)) {
    startedAt = src.startedAt;
  }
  return {
    name: cleanText(src.name, 'runner', RUNNER_NAME_MAX),
    hostname: cleanText(src.hostname, '', RUNNER_HOST_MAX),
    version: cleanText(src.version, '', RUNNER_VERSION_MAX),
    startedAt,
  };
}
