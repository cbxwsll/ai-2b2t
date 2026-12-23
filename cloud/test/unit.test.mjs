// Unit tests for the ai-2b2t hub modules that do not need a network.
// Run: node --test test/unit.test.mjs   (Node >= 22)

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  accountAad,
  decryptSecret,
  encryptSecret,
  isSecretRecord,
  safeEqualString,
} from '../src/crypto.mjs';
import { HttpError } from '../src/errors.mjs';
import { Logger } from '../src/logger.mjs';
import {
  LIMITS,
  parseAccountUpsert,
  parseAccountsRequest,
  parseLogBody,
  parseMemoryPatch,
  parsePlanPatch,
  parseRpcBody,
} from '../src/validate.mjs';
import { Store, writeJsonAtomic } from '../src/store.mjs';
import { loadConfig, loadSeedFile } from '../src/config.mjs';

const STATE_KEY = 'test-state-key-0123456789abcdef0123456789abcdef';
const SEED = [
  { id: 'owner', name: 'BotOwner', password: 'pw-owner-secret', role: 'owner', enabled: true, autoRegister: true },
  { id: 'primary', name: 'BotPrimary', password: 'pw-primary-secret', role: 'primary', enabled: true, autoRegister: true },
];
const PUBLIC_KEYS = ['id', 'name', 'role', 'enabled', 'registered', 'autoRegister', 'note'];

function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai2b2t-unit-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeStore(t, { seedAccounts = SEED, stateKey = STATE_KEY } = {}) {
  const dir = tmpDir(t);
  const dataDir = path.join(dir, 'data');
  const logger = new Logger({ logDir: path.join(dir, 'logs'), stdout: false });
  logger.addSecrets([stateKey, ...seedAccounts.map((a) => a.password)]);
  const store = new Store({ dataDir, stateKey, seedAccounts, logger });
  return { store, dataDir, logger, dir };
}

function assertValidationError(fn, code = 'validation_error') {
  try {
    fn();
  } catch (err) {
    assert.ok(err instanceof HttpError, `expected HttpError, got ${err}`);
    assert.equal(err.status, 400);
    if (code) assert.equal(err.code, code);
    return err;
  }
  assert.fail('expected function to throw');
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

// ---------------------------------------------------------------- crypto

test('crypto: AES-256-GCM roundtrip, random nonce, tamper/wrong-key/AAD rejection', () => {
  const aad = accountAad('primary');
  const a = encryptSecret('s3cret-密码', STATE_KEY, aad);
  const b = encryptSecret('s3cret-密码', STATE_KEY, aad);
  assert.notEqual(a.nonce, b.nonce);
  assert.notEqual(a.ciphertext, b.ciphertext);
  assert.equal(a.alg, 'aes-256-gcm');
  assert.equal(a.kdf, 'scrypt');
  assert.ok(isSecretRecord(a));
  assert.ok(!JSON.stringify(a).includes('s3cret'));
  assert.equal(decryptSecret(a, STATE_KEY, aad), 's3cret-密码');
  assert.equal(decryptSecret(b, STATE_KEY, accountAad('primary')), 's3cret-密码');

  // wrong key
  assert.throws(() => decryptSecret(a, `${STATE_KEY}-other`, aad), /could not be decrypted/);
  // wrong AAD (record moved to another account id)
  assert.throws(() => decryptSecret(a, STATE_KEY, accountAad('owner')), /could not be decrypted/);
  // tampered ciphertext / tag
  const tampered = { ...a, ciphertext: Buffer.from('not the ciphertext').toString('base64') };
  assert.throws(() => decryptSecret(tampered, STATE_KEY, aad), /could not be decrypted/);
  const badTag = { ...a, tag: Buffer.alloc(16, 0).toString('base64') };
  assert.throws(() => decryptSecret(badTag, STATE_KEY, aad), /could not be decrypted/);
  // unsupported / malformed records
  assert.throws(() => decryptSecret({ ...a, v: 2 }, STATE_KEY, aad), /unsupported format/);
  assert.throws(() => decryptSecret({ ...a, kdfParams: { N: 1, r: 8, p: 1 } }, STATE_KEY, aad), /invalid KDF/);
  assert.throws(() => decryptSecret(null, STATE_KEY, aad), /invalid format/);
});

test('crypto: constant-time token comparison', () => {
  assert.equal(safeEqualString('token-aaaa', 'token-aaaa'), true);
  assert.equal(safeEqualString('token-aaaa', 'token-bbbb'), false);
  assert.equal(safeEqualString('token-aaaa', 'token-aaaa-longer'), false);
  assert.equal(safeEqualString('', ''), false);
  assert.equal(safeEqualString(undefined, 'x'), false);
});

// ---------------------------------------------------------------- validation

test('validate plan patch: scalar merge fields, steps shape, limits, step ids', () => {
  assert.deepEqual(parsePlanPatch({}), {});
  const patch = parsePlanPatch({
    goal: 'g',
    notes: '',
    nextStep: null,
    currentStepId: 's1',
    updatedBy: '  device-A  ',
    steps: [{ id: 's1', title: 'first', status: 'pending', note: 'n', extra: 'ignored' }],
  });
  assert.equal(patch.goal, 'g');
  assert.equal(patch.nextStep, null);
  assert.equal(patch.currentStepId, 's1');
  assert.equal(patch.updatedBy, 'device-A');
  assert.deepEqual(patch.steps, [{ id: 's1', title: 'first', status: 'pending', note: 'n' }]);

  assertValidationError(() => parsePlanPatch({ steps: [{ id: 'a', title: 't', status: 'bogus' }] }));
  assertValidationError(() => parsePlanPatch({ steps: [{ id: 'a', title: 't', status: 'pending' }, { id: 'a', title: 'u', status: 'done' }] }));
  assertValidationError(() => parsePlanPatch({ steps: 'nope' }));
  assertValidationError(() => parsePlanPatch({ steps: [{ id: '', title: 't', status: 'pending' }] }));
  assertValidationError(() => parsePlanPatch({ steps: [{ id: 'a', title: '  ', status: 'pending' }] }));
  assertValidationError(() => parsePlanPatch({ goal: 5 }));
  assertValidationError(() => parsePlanPatch({ currentStepId: null, nextStep: 7 }));
  assertValidationError(() => parsePlanPatch({ updatedBy: 'x'.repeat(200) }));
  const tooMany = Array.from({ length: LIMITS.planSteps + 1 }, (_, i) => ({ id: `s${i}`, title: 't', status: 'pending' }));
  assertValidationError(() => parsePlanPatch({ steps: tooMany }));
  assert.equal(parsePlanPatch({ steps: tooMany.slice(0, LIMITS.planSteps) }).steps.length, LIMITS.planSteps);
});

test('validate memory patch: reserved keys rejected, values arbitrary JSON, keys validated', () => {
  const patch = parseMemoryPatch({
    set: { waypoint: { x: 1, y: 2, z: 3 }, list: [1, 'two', null], n: null, flag: true },
    delete: ['old'],
    updatedBy: 'device-A',
  });
  assert.deepEqual(JSON.parse(JSON.stringify(patch.set)), {
    waypoint: { x: 1, y: 2, z: 3 },
    list: [1, 'two', null],
    n: null,
    flag: true,
  });
  assert.deepEqual(patch.delete, ['old']);
  assert.equal(patch.updatedBy, 'device-A');
  assertValidationError(() => parseMemoryPatch({ set: { ['__proto__']: { polluted: true } } }));
  assertValidationError(() => parseMemoryPatch({ set: { constructor: 1 } }));
  assertValidationError(() => parseMemoryPatch({ set: { prototype: 1 } }));
  assertValidationError(() => parseMemoryPatch({ set: { '': 1 } }));
  assertValidationError(() => parseMemoryPatch({ set: { ['bad\nkey']: 1 } }));
  assertValidationError(() => parseMemoryPatch({ set: [] }));
  assertValidationError(() => parseMemoryPatch({ delete: 'x' }));
  assertValidationError(() => parseMemoryPatch({ delete: ['ok', 7] }));
  assert.deepEqual(parseMemoryPatch({}), {});
});

test('validate rpc body: method, params, waitMs default/clamp/range', () => {
  assert.deepEqual(parseRpcBody({ method: 'ping' }), { method: 'ping', params: {}, waitMs: 30000 });
  assert.equal(parseRpcBody({ method: 'ping', waitMs: 999999 }).waitMs, 180000);
  assert.equal(parseRpcBody({ method: 'ping', waitMs: 0 }).waitMs, 0);
  assert.equal(parseRpcBody({ method: 'macro', params: { name: 'goto' }, waitMs: 1234 }).waitMs, 1234);
  assert.equal(parseRpcBody({ method: 'ping', runner: 'my-pc' }).method, 'ping');
  assertValidationError(() => parseRpcBody({}));
  assertValidationError(() => parseRpcBody({ method: 'bad method!' }));
  assertValidationError(() => parseRpcBody({ method: 'ping', params: [] }));
  assertValidationError(() => parseRpcBody({ method: 'ping', waitMs: -1 }));
  assertValidationError(() => parseRpcBody({ method: 'ping', waitMs: 'soon' }));
  assertValidationError(() => parseRpcBody({ method: 'ping', waitMs: Infinity }));
});

test('validate accounts request: actions, roles, ids, password omission semantics', () => {
  assert.deepEqual(parseAccountsRequest({ action: 'list' }), { action: 'list' });
  const del = parseAccountsRequest({ action: 'delete', id: 'alt-2' });
  assert.deepEqual(del, { action: 'delete', id: 'alt-2' });

  const add = parseAccountUpsert({ name: '  New Alt  ', password: 'pw', role: 'alt' });
  assert.deepEqual(add, { name: 'New Alt', password: 'pw', role: 'alt' });
  // empty password == not provided (keeps old on update; rejected on add by the store)
  assert.deepEqual(parseAccountUpsert({ id: 'owner', password: '' }), { id: 'owner' });
  assert.deepEqual(parseAccountUpsert({ id: 'owner', note: null }), { id: 'owner', note: '' });
  assert.deepEqual(parseAccountUpsert({ id: 'owner', registered: true, enabled: false }), { id: 'owner', registered: true, enabled: false });

  assertValidationError(() => parseAccountsRequest({}));
  assertValidationError(() => parseAccountsRequest({ action: 'bogus' }));
  assertValidationError(() => parseAccountsRequest({ action: 'upsert' }));
  assertValidationError(() => parseAccountsRequest({ action: 'delete' }));
  assertValidationError(() => parseAccountsRequest({ action: 'delete', id: '../etc' }));
  assertValidationError(() => parseAccountsRequest({ action: 'upsert', account: { name: 'x', password: 'p', role: 'admin' } }));
  assertValidationError(() => parseAccountsRequest({ action: 'upsert', account: { name: 'x', password: 'p', role: 'alt', id: 'bad id' } }));
  assertValidationError(() => parseAccountsRequest({ action: 'upsert', account: { name: 'x', password: 'p\n', role: 'alt' } }));
  assertValidationError(() => parseAccountsRequest({ action: 'upsert', account: { name: 'x', password: 5, role: 'alt' } }));
});

test('validate log body: level, message limit, data size limit', () => {
  assert.deepEqual(parseLogBody({ message: 'hello' }), { level: 'info', message: 'hello', data: undefined });
  assert.deepEqual(parseLogBody({ level: 'warn', message: 'm', data: { a: 1 } }), { level: 'warn', message: 'm', data: { a: 1 } });
  assertValidationError(() => parseLogBody({}));
  assertValidationError(() => parseLogBody({ message: '' }));
  assertValidationError(() => parseLogBody({ level: 'trace', message: 'm' }));
  assertValidationError(() => parseLogBody({ message: 'm', data: 'x'.repeat(LIMITS.logDataBytes + 10) }));
});

// ---------------------------------------------------------------- logger

test('logger: redacts known secrets in messages, nested fields and agent logs', (t) => {
  const dir = tmpDir(t);
  const logger = new Logger({ logDir: path.join(dir, 'logs'), stdout: false });
  logger.addSecrets(['TOPSECRET-TOKEN-123', 'pw-owner-secret']);
  logger.info('hello TOPSECRET-TOKEN-123', { nested: { token: 'TOPSECRET-TOKEN-123', arr: ['pw-owner-secret'] } });
  logger.agent({ level: 'warn', message: 'login pw-owner-secret failed', data: { auth: 'TOPSECRET-TOKEN-123' } });
  const raw = fs.readFileSync(path.join(dir, 'logs', 'hub.log'), 'utf8');
  assert.ok(!raw.includes('TOPSECRET-TOKEN-123'));
  assert.ok(!raw.includes('pw-owner-secret'));
  assert.ok(raw.includes('[REDACTED]'));
  const lines = raw.trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(lines.length, 2);
  assert.equal(lines[1].msg, 'agent.log');
  assert.equal(lines[1].data.auth, '[REDACTED]');
});

// ---------------------------------------------------------------- store: plan

test('store plan: defaults, merge semantics, steps replacement, persistence', (t) => {
  const { store, dataDir } = makeStore(t);
  assert.deepEqual(store.getPlan(), {
    goal: '',
    steps: [],
    currentStepId: null,
    nextStep: null,
    notes: '',
    updatedAt: null,
    updatedBy: null,
  });

  const p1 = store.updatePlan(parsePlanPatch({
    goal: 'Reach main server',
    steps: [{ id: 's1', title: 'Register', status: 'in_progress' }, { id: 's2', title: 'Queue', status: 'pending' }],
    currentStepId: 's1',
    nextStep: 's2',
    notes: 'n',
    updatedBy: 'device-A',
  }));
  assert.equal(p1.goal, 'Reach main server');
  assert.equal(p1.updatedBy, 'device-A');
  assert.ok(typeof p1.updatedAt === 'string' && !Number.isNaN(Date.parse(p1.updatedAt)));
  assert.equal(p1.steps.length, 2);

  // scalar merge: only notes + nextStep change, steps/currentStepId stay
  const p2 = store.updatePlan(parsePlanPatch({ notes: 'updated notes', nextStep: 's3' }));
  assert.equal(p2.notes, 'updated notes');
  assert.equal(p2.nextStep, 's3');
  assert.equal(p2.goal, 'Reach main server');
  assert.deepEqual(p2.steps, p1.steps);
  assert.equal(p2.currentStepId, 's1');
  assert.equal(p2.updatedBy, 'agent'); // server default

  // steps replacement; currentStepId not provided -> stale id auto-cleared
  const p3 = store.updatePlan(parsePlanPatch({ steps: [{ id: 'n1', title: 'New', status: 'pending' }] }));
  assert.deepEqual(p3.steps.map((s) => s.id), ['n1']);
  assert.equal(p3.currentStepId, null);

  // explicit dangling currentStepId is rejected and does not mutate state
  assertValidationError(() => store.updatePlan(parsePlanPatch({ steps: [{ id: 'n1', title: 'New', status: 'pending' }], currentStepId: 'missing' })));
  assert.equal(store.getPlan().currentStepId, null);

  // explicit valid currentStepId works
  const p4 = store.updatePlan(parsePlanPatch({ currentStepId: 'n1', updatedBy: 'device-B' }));
  assert.equal(p4.currentStepId, 'n1');
  assert.equal(p4.updatedBy, 'device-B');

  // persistence across a fresh store instance
  const dir = tmpDir(t);
  const logger = new Logger({ logDir: path.join(dir, 'logs'), stdout: false });
  const s2 = new Store({ dataDir, stateKey: STATE_KEY, seedAccounts: [], logger });
  assert.deepEqual(s2.getPlan(), p4);
  assert.ok(!fs.readdirSync(dataDir).some((f) => f.includes('.tmp-')));

  // clearing with null
  const p5 = store.updatePlan(parsePlanPatch({ currentStepId: null, nextStep: null, goal: '' }));
  assert.equal(p5.currentStepId, null);
  assert.equal(p5.nextStep, null);
  assert.equal(p5.goal, '');
});

// ---------------------------------------------------------------- store: memory

test('store memory: set/delete, arbitrary JSON, size limit, reserved keys, persistence', (t) => {
  const { store, dataDir } = makeStore(t);
  assert.deepEqual(store.getMemory(), {});

  let memory = store.updateMemory(parseMemoryPatch({
    set: { 'waypoint.base': { x: 10, y: 64, z: -20 }, pref: 'aggressive', n: null, arr: [1, 2] },
    updatedBy: 'device-A',
  }));
  assert.deepEqual(memory, { 'waypoint.base': { x: 10, y: 64, z: -20 }, pref: 'aggressive', n: null, arr: [1, 2] });
  const saved = readJson(path.join(dataDir, 'memory.json'));
  assert.equal(saved.updatedBy, 'device-A');
  assert.ok(typeof saved.updatedAt === 'string');

  // delete + set in the same call: set wins for shared key
  memory = store.updateMemory(parseMemoryPatch({ delete: ['pref', 'missing', 'n'], set: { n: 5, other: true } }));
  assert.deepEqual(memory, { 'waypoint.base': { x: 10, y: 64, z: -20 }, arr: [1, 2], n: 5, other: true });

  // 200 KiB total limit, enforced before mutating
  const before = JSON.stringify(store.getMemory());
  const big = 'x'.repeat(LIMITS.memoryBytes);
  const err = assertValidationError(() => store.updateMemory(parseMemoryPatch({ set: { big } })), 'memory_limit_exceeded');
  assert.match(err.message, /memory would be/);
  assert.equal(JSON.stringify(store.getMemory()), before);
  assert.ok(!fs.existsSync(path.join(dataDir, 'memory.json.tmp')));

  // delete everything persisted
  store.updateMemory(parseMemoryPatch({ delete: Object.keys(store.getMemory()) }));
  assert.deepEqual(store.getMemory(), {});
  const dir = tmpDir(t);
  const logger = new Logger({ logDir: path.join(dir, 'logs'), stdout: false });
  const s2 = new Store({ dataDir, stateKey: STATE_KEY, seedAccounts: [], logger });
  assert.deepEqual(s2.getMemory(), {});
});

// ---------------------------------------------------------------- store: accounts

test('store accounts: seed, encrypted at rest, public projection hides passwords', (t) => {
  const { store, dataDir } = makeStore(t);
  const pub = store.listPublicAccounts();
  assert.equal(pub.length, 2);
  assert.deepEqual(Object.keys(pub[0]), PUBLIC_KEYS);
  assert.equal(pub[0].id, 'owner');
  assert.equal(pub[0].name, 'BotOwner');
  assert.equal(pub[0].role, 'owner');
  assert.equal(pub[0].enabled, true);
  assert.equal(pub[0].registered, false);
  assert.equal(pub[0].autoRegister, true);
  assert.equal(pub[1].id, 'primary');
  assert.equal(pub[1].name, 'BotPrimary');
  assert.ok(!JSON.stringify(pub).includes('password'));

  // plaintext passwords must not appear anywhere in accounts.json
  const raw = fs.readFileSync(path.join(dataDir, 'accounts.json'), 'utf8');
  assert.ok(!raw.includes('pw-owner-secret'));
  assert.ok(!raw.includes('pw-primary-secret'));
  assert.ok(raw.includes('"passwordEnc"'));
  assert.ok(raw.includes('"ciphertext"'));
  const stored = readJson(path.join(dataDir, 'accounts.json'));
  assert.equal(stored.accounts.length, 2);
  assert.ok(isSecretRecord(stored.accounts[0].passwordEnc));

  // runner config decrypts fresh from the store, every call
  const rc = store.getRunnerAccounts();
  assert.equal(rc.length, 2);
  assert.deepEqual(Object.keys(rc[0]), ['id', 'name', 'password', 'role', 'enabled', 'autoRegister', 'note']);
  assert.equal(rc[0].password, 'pw-owner-secret');
  assert.equal(rc[1].password, 'pw-primary-secret');
});

test('store accounts: upsert add/update semantics, password preservation, delete, seed reconciliation', (t) => {
  const { store, dataDir } = makeStore(t);

  // add derived id (alt -> id "alt"), defaults
  let pub = store.upsertAccount(parseAccountUpsert({ name: 'Alt One', password: 'pw-alt-1', role: 'alt' }));
  assert.equal(pub.length, 3);
  const alt = pub.find((a) => a.id === 'alt');
  assert.ok(alt);
  assert.equal(alt.autoRegister, false);
  assert.equal(alt.enabled, true);
  assert.equal(alt.registered, false);
  assert.equal(alt.note, '');
  assert.equal(store.getRunnerAccounts().find((a) => a.id === 'alt').password, 'pw-alt-1');

  // adding another alt without a unique id -> 409; with supplied id works
  try {
    store.upsertAccount(parseAccountUpsert({ name: 'Alt Two', password: 'pw-alt-2', role: 'alt' }));
    assert.fail('expected account_exists');
  } catch (err) {
    assert.ok(err instanceof HttpError);
    assert.equal(err.status, 409);
    assert.equal(err.code, 'account_exists');
  }
  pub = store.upsertAccount(parseAccountUpsert({ id: 'alt-2', name: 'Alt Two', password: 'pw-alt-2', role: 'alt', autoRegister: true, note: 'second' }));
  assert.equal(pub.find((a) => a.id === 'alt-2').note, 'second');
  assert.equal(pub.find((a) => a.id === 'alt-2').autoRegister, true);

  // update without password keeps the old password (round-trip through disk)
  pub = store.upsertAccount(parseAccountUpsert({ id: 'alt', name: 'Alt One Renamed', enabled: false }));
  assert.equal(pub.find((a) => a.id === 'alt').name, 'Alt One Renamed');
  assert.equal(pub.find((a) => a.id === 'alt').enabled, false);
  let rc = store.getRunnerAccounts();
  assert.equal(rc.find((a) => a.id === 'alt').password, 'pw-alt-1');
  assert.equal(rc.find((a) => a.id === 'alt').enabled, false);

  // update with a new password re-encrypts; old plaintext is gone from disk
  store.upsertAccount(parseAccountUpsert({ id: 'alt', password: 'pw-alt-NEW' }));
  rc = store.getRunnerAccounts();
  assert.equal(rc.find((a) => a.id === 'alt').password, 'pw-alt-NEW');
  const raw = fs.readFileSync(path.join(dataDir, 'accounts.json'), 'utf8');
  assert.ok(!raw.includes('pw-alt-1'));
  assert.ok(!raw.includes('pw-alt-NEW'));

  // update misses name/role errors; unknown id + incomplete add errors
  assertValidationError(() => store.upsertAccount(parseAccountUpsert({ id: 'ghost2', role: 'alt', name: 'No Password' })));
  assertValidationError(() => store.upsertAccount(parseAccountUpsert({ id: 'ghost', name: 'Ghost' })));

  // registered flag round-trips
  pub = store.upsertAccount(parseAccountUpsert({ id: 'primary', registered: true }));
  assert.equal(pub.find((a) => a.id === 'primary').registered, true);

  // delete
  pub = store.deleteAccount('alt-2');
  assert.ok(!pub.some((a) => a.id === 'alt-2'));
  try {
    store.deleteAccount('alt-2');
    assert.fail('expected account_not_found');
  } catch (err) {
    assert.ok(err instanceof HttpError);
    assert.equal(err.status, 404);
    assert.equal(err.code, 'account_not_found');
  }

  // --- seed reconciliation on a fresh Store over the same data dir:
  // existing accounts are never overwritten (changed password / name / enabled survive),
  // missing seed accounts are added again.
  const dir = tmpDir(t);
  const logger = new Logger({ logDir: path.join(dir, 'logs'), stdout: false });
  const s2 = new Store({ dataDir, stateKey: STATE_KEY, seedAccounts: SEED, logger });
  assert.equal(s2.getRunnerAccounts().find((a) => a.id === 'alt').password, 'pw-alt-NEW');
  assert.equal(s2.getRunnerAccounts().find((a) => a.id === 'primary').password, 'pw-primary-secret');
  assert.equal(s2.listPublicAccounts().find((a) => a.id === 'alt').name, 'Alt One Renamed');
  assert.equal(s2.listPublicAccounts().find((a) => a.id === 'alt').enabled, false);
  assert.equal(s2.listPublicAccounts().find((a) => a.id === 'primary').registered, true);

  // a missing seed account (owner deleted) is re-added with the seed password
  s2.deleteAccount('owner');
  const s3 = new Store({ dataDir, stateKey: STATE_KEY, seedAccounts: SEED, logger });
  assert.deepEqual(s3.listPublicAccounts().map((a) => a.id).sort(), ['alt', 'owner', 'primary']);
  assert.equal(s3.getRunnerAccounts().find((a) => a.id === 'owner').password, 'pw-owner-secret');
});

test('store accounts: wrong state key is reported as an internal decryption failure, not a leak', (t) => {
  const { dataDir } = makeStore(t);
  const dir = tmpDir(t);
  const logger = new Logger({ logDir: path.join(dir, 'logs'), stdout: false });
  const store = new Store({ dataDir, stateKey: 'another-state-key-0123456789abcdef0123456789', seedAccounts: [], logger });
  assert.throws(() => store.getRunnerAccounts(), /unable to decrypt password for account/);
});

// ---------------------------------------------------------------- store: jobs & runtime

test('store jobs: create, done/failed, failPending, interrupted-on-restart, persistence', (t) => {
  const { store, dataDir } = makeStore(t);
  const j1 = store.createJob('ping');
  assert.equal(j1.status, 'pending');
  assert.equal(j1.method, 'ping');
  assert.equal(j1.result, undefined);
  assert.equal(j1.error, undefined);
  const done = store.completeJob(j1.id, { status: 'done', result: { pong: true } });
  assert.equal(done.status, 'done');
  assert.deepEqual(done.result, { pong: true });
  assert.ok(typeof done.finishedAt === 'string');
  assert.equal(store.completeJob(j1.id, { status: 'done', result: 1 }), null); // not pending anymore

  const j2 = store.createJob('action');
  const failed = store.failJob(j2.id, { code: 'not_in_main', message: 'nope' });
  assert.equal(failed.status, 'failed');
  assert.deepEqual(failed.error, { code: 'not_in_main', message: 'nope' });
  assert.equal(failed.result, undefined);

  // newest first
  const j3 = store.createJob('status');
  assert.deepEqual(store.listJobs().map((j) => j.id), [j3.id, j2.id, j1.id]);
  assert.equal(store.countPending(), 1);

  const j4 = store.createJob('macro');
  const pending = store.failPending({ code: 'runner_offline', message: 'gone' });
  assert.deepEqual(pending.map((j) => j.id).sort(), [j3.id, j4.id].sort());
  assert.equal(store.countPending(), 0);

  // reload: done/failed kept, pending becomes failed with hub_restarted
  const j5 = store.createJob('hang');
  const dir = tmpDir(t);
  const logger = new Logger({ logDir: path.join(dir, 'logs'), stdout: false });
  const s2 = new Store({ dataDir, stateKey: STATE_KEY, seedAccounts: [], logger });
  const reloaded = s2.getJob(j5.id);
  assert.equal(reloaded.status, 'failed');
  assert.equal(reloaded.error.code, 'hub_restarted');
  assert.equal(s2.getJob(j1.id).status, 'done');
  assert.deepEqual(s2.getJob(j1.id).result, { pong: true });
  assert.equal(s2.countPending(), 0);
});

test('store runtime: snapshot online override, offline snapshot kept, throttled writes <= 1/s', async (t) => {
  const { store, dataDir } = makeStore(t);
  const runtimeFile = path.join(dataDir, 'runtime.json');
  assert.equal(store.getRunnerView(false), null);
  assert.equal(store.getRunnerView(true), null);

  store.markRunnerConnected('2026-12-22T00:00:00.000Z');
  store.setRunnerHello({ name: 'my-pc', hostname: 'PC', version: '1.0.0', startedAt: '2026-12-22T00:00:00.000Z' }, '2026-12-22T00:00:00.000Z');
  // hello only -> skeleton while connected, offline skeleton after disconnect
  const skel = store.getRunnerView(true);
  assert.equal(skel.online, true);
  assert.equal(skel.runner.name, 'my-pc');
  assert.deepEqual(skel.accounts, []);
  assert.equal(skel.slots.maxMain, 2);

  const state = (marker) => ({
    online: true,
    runner: { name: 'my-pc', hostname: 'PC', version: '1.0.0' },
    updatedAt: `2026-12-22T00:00:0${marker}.000Z`,
    desired: [{ accountId: 'primary', target: 'primary' }],
    accounts: [{ id: 'primary', name: 'BotPrimary', role: 'primary', phase: 'main', running: true }],
    slots: { login: 0, queue: 0, main: 1, maxLogin: 1, maxMain: 2 },
    activeAccountId: 'primary',
    jobs: [],
    limits: { maxLogin: 1, maxMain: 2 },
    marker,
  });
  assert.equal(store.setRunnerState(state(1)), true);
  store.setRunnerState(state(2));
  store.setRunnerState(state(3));
  // First write is immediate; later ones are coalesced to <= 1/s with a trailing write.
  await new Promise((r) => setTimeout(r, 1150));
  const onDisk = readJson(runtimeFile);
  assert.equal(onDisk.runner.marker, 3);
  assert.equal(onDisk.runner.online, true);
  const view = store.getRunnerView(true);
  assert.equal(view.online, true);
  assert.equal(view.marker, 3);
  assert.equal(view.accounts[0].phase, 'main');

  // disconnect: snapshot kept with online:false and persisted immediately
  store.markRunnerOffline('2026-12-22T00:00:05.000Z');
  const offline = store.getRunnerView(false);
  assert.equal(offline.online, false);
  assert.equal(offline.marker, 3);
  assert.equal(readJson(runtimeFile).runner.online, false);
  assert.equal(store.getRunnerView(true).online, true); // hub overrides when WS is up

  // invalid state rejected
  assert.equal(store.setRunnerState(null), false);
  assert.equal(store.setRunnerState('nope'), false);

  // fresh Store instance after a "restart" serves the snapshot with online:false
  const dir = tmpDir(t);
  const logger = new Logger({ logDir: path.join(dir, 'logs'), stdout: false });
  const s2 = new Store({ dataDir, stateKey: STATE_KEY, seedAccounts: [], logger });
  const after = s2.getRunnerView(false);
  assert.equal(after.online, false);
  assert.equal(after.marker, 3);
  assert.equal(s2.getRunnerView(true).online, true);
});

// ---------------------------------------------------------------- config / seed

test('config: required env, validation, seed loading', (t) => {
  const base = {
    AI2B2T_AGENT_TOKEN: 'agent-token-0123456789abcdef',
    AI2B2T_RUNNER_TOKEN: 'runner-token-0123456789abcdef',
    AI2B2T_STATE_KEY: 'state-key-0123456789abcdef0123456789abcdef',
  };
  const config = loadConfig(base);
  assert.equal(config.port, 8791);
  assert.equal(config.host, '127.0.0.1');
  assert.equal(config.agentToken, base.AI2B2T_AGENT_TOKEN);
  assert.equal(config.hubName, 'ai2b2t-hub');

  assert.throws(() => loadConfig({}), /missing required environment variable/);
  assert.throws(() => loadConfig({ ...base, AI2B2T_AGENT_TOKEN: '' }), /missing required environment variable/);
  assert.throws(() => loadConfig({ ...base, AI2B2T_AGENT_TOKEN: 'short' }), /too short/);
  assert.throws(() => loadConfig({ ...base, AI2B2T_RUNNER_TOKEN: base.AI2B2T_AGENT_TOKEN }), /must differ/);
  assert.throws(() => loadConfig({ ...base, AI2B2T_PORT: 'abc' }), /AI2B2T_PORT must be an integer/);
  assert.throws(() => loadConfig({ ...base, AI2B2T_PORT: '70000' }), /AI2B2T_PORT must be <= 65535/);
  // error messages must never contain secret values
  try {
    loadConfig({ ...base, AI2B2T_RUNNER_TOKEN: 'x' });
  } catch (err) {
    assert.ok(!err.message.includes(base.AI2B2T_AGENT_TOKEN));
  }

  const dir = tmpDir(t);
  const seedFile = path.join(dir, 'seed.json');
  fs.writeFileSync(seedFile, JSON.stringify({
    accounts: [
      { id: 'owner', name: 'BotOwner', password: 'pw1', role: 'owner', enabled: true, autoRegister: true },
      { id: 'primary', name: 'BotPrimary', password: 'pw2', role: 'primary', enabled: true, autoRegister: true },
      { id: 'bad', name: '', password: '', role: 'alt' },
    ],
  }));
  const warnings = [];
  const seeds = loadSeedFile(seedFile, (w) => warnings.push(w));
  assert.equal(seeds.length, 2);
  assert.equal(seeds[0].password, 'pw1');
  assert.equal(warnings.length, 1);
  assert.deepEqual(loadSeedFile(path.join(dir, 'missing.json')), []);
  fs.writeFileSync(path.join(dir, 'broken.json'), '{not json');
  assert.throws(() => loadSeedFile(path.join(dir, 'broken.json')), /not valid JSON/);
});

test('store: corrupt state file is backed up and defaults are used', (t) => {
  const { dataDir } = makeStore(t);
  fs.writeFileSync(path.join(dataDir, 'plan.json'), '{ definitely not json');
  const dir = tmpDir(t);
  const logger = new Logger({ logDir: path.join(dir, 'logs'), stdout: false });
  const store = new Store({ dataDir, stateKey: STATE_KEY, seedAccounts: SEED, logger });
  assert.equal(store.getPlan().goal, '');
  const backups = fs.readdirSync(dataDir).filter((f) => f.startsWith('plan.json.corrupt-'));
  assert.equal(backups.length, 1);
  // seeding still works for accounts after corruption
  assert.equal(store.listPublicAccounts().length, 2);
});

test('store: writeJsonAtomic replaces files without leaving temp files', (t) => {
  const dir = tmpDir(t);
  const file = path.join(dir, 'x.json');
  writeJsonAtomic(file, { a: 1 });
  writeJsonAtomic(file, { a: 2 });
  assert.deepEqual(readJson(file), { a: 2 });
  assert.deepEqual(fs.readdirSync(dir), ['x.json']);
});
