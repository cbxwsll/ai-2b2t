import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ACTIVE_PHASES,
  canStartLogin,
  chooseStarts,
  computeSlots,
  nextRetryDelay,
  slotOfPhase,
} from '../src/scheduler.js';

const LIMITS = { maxLogin: 1, maxMain: 2 };
const T0 = 1_700_000_000_000;

function mk(id, phase, extra = {}) {
  return { id, name: id, enabled: true, phase, autoRetry: true, retryAt: null, ...extra };
}

function desired(...ids) {
  return ids.map((id) => ({ accountId: id, target: id }));
}

/** Apply a step: launched accounts move to `launching`, then we set phases manually. */
function starts(accounts, desiredList, now = T0) {
  return chooseStarts({ desired: desiredList, accounts, now, limits: LIMITS });
}

test('slot mapping follows the contract: login/queue phases occupy the login slot', () => {
  for (const p of ['launching', 'connecting', 'login', 'register', 'compass', 'queue']) {
    assert.equal(slotOfPhase(p), 'login', `${p} should be a login/queue slot`);
    assert.ok(ACTIVE_PHASES.has(p));
  }
  assert.equal(slotOfPhase('main'), 'main');
  for (const p of ['stopped', 'disconnected', 'error']) {
    assert.equal(slotOfPhase(p), null);
    assert.ok(!ACTIVE_PHASES.has(p));
  }
});

test('computeSlots: login counts the whole login/queue slot, queue is the subset', () => {
  const accounts = [
    mk('A', 'queue'),
    mk('B', 'main'),
    mk('C', 'stopped'),
    mk('D', 'launching'),
    mk('E', 'register'),
    mk('F', 'error'),
  ];
  assert.deepEqual(computeSlots(accounts, LIMITS), { login: 3, queue: 1, main: 1, maxLogin: 1, maxMain: 2 });
});

test('canStartLogin enforces 1 login/queue and 2 main', () => {
  const base = { login: 0, queue: 0, main: 0, maxLogin: 1, maxMain: 2 };
  assert.equal(canStartLogin(base), true, 'empty: start allowed');
  assert.equal(canStartLogin({ ...base, main: 1 }), true, '1 in main, login slot free: allowed');
  assert.equal(canStartLogin({ ...base, main: 2 }), false, '2 in main: no login attempt');
  assert.equal(canStartLogin({ ...base, login: 1 }), false, 'login slot busy: blocked');
  assert.equal(canStartLogin({ ...base, login: 1, queue: 1 }), false, 'queueing: blocked');
  assert.equal(canStartLogin({ ...base, main: 1, login: 1 }), false, '1 main + 1 logging in: blocked');
  // With a hypothetical maxLogin=2, queue still blocks and main+login must stay < maxMain.
  assert.equal(canStartLogin({ ...base, maxLogin: 2, login: 1, main: 0 }), true);
  assert.equal(canStartLogin({ ...base, maxLogin: 2, login: 1, main: 1 }), false);
  assert.equal(canStartLogin({ ...base, maxLogin: 2, queue: 1 }), false);
});

test('never starts anything when nothing is desired', () => {
  const accounts = [mk('A', 'stopped'), mk('B', 'stopped'), mk('C', 'stopped')];
  assert.deepEqual(starts(accounts, []), []);
  assert.deepEqual(starts(accounts, [], T0 + 999999), []);
});

test('A/B/C sequence: only one login/queue attempt at a time, main capped at 2', () => {
  const accounts = [mk('A', 'stopped'), mk('B', 'stopped'), mk('C', 'stopped')];
  const d = desired('A', 'B', 'C');

  // Nothing active: exactly one account (A) starts.
  let s = starts(accounts, d);
  assert.deepEqual(s, ['A']);
  accounts[0].phase = 'launching';
  assert.deepEqual(starts(accounts, d), [], 'A launching occupies the login slot');

  // A logging in / registering / using compass / queueing: still only A.
  for (const p of ['connecting', 'login', 'register', 'compass', 'queue']) {
    accounts[0].phase = p;
    assert.deepEqual(starts(accounts, d), [], `A ${p}: B must wait`);
  }

  // A enters main: B may now log in/queue.
  accounts[0].phase = 'main';
  assert.deepEqual(starts(accounts, d), ['B']);
  accounts[1].phase = 'queue';
  assert.deepEqual(starts(accounts, d), [], 'A main + B queue: C waits');

  // B reaches main: A+B in main, C waits.
  accounts[1].phase = 'main';
  assert.deepEqual(starts(accounts, d), [], 'A+B main: C waits');
  accounts[0].phase = 'queue'; // hypothetical (not possible), still no
  assert.deepEqual(starts(accounts, d), [], 'login slot busy: C waits');
  accounts[0].phase = 'main';

  // A leaves via stop (removed from desired): C starts while B stays in main.
  accounts[0].phase = 'stopped';
  const afterAStop = desired('B', 'C');
  assert.deepEqual(starts(accounts, afterAStop), ['C'], 'A stopped/removed: C may start');
  accounts[2].phase = 'queue';
  assert.deepEqual(starts(accounts, afterAStop), [], 'none left to start while C queues');
  accounts[2].phase = 'main';
  // If A is started again explicitly while B and C are in main, it must wait.
  assert.deepEqual(starts(accounts, desired('A', 'B', 'C'), T0 + 10000), [], 'B+C main full: A must wait');
  // When B drops, A can start again.
  accounts[1].phase = 'disconnected';
  accounts[1].retryAt = T0 + 20000;
  assert.deepEqual(starts(accounts, desired('A', 'B', 'C'), T0 + 10000), ['A'], 'B left: A starts');
});

test('A/B/C sequence with queue: A queues then enters main, B may log in/queue', () => {
  const accounts = [mk('A', 'stopped'), mk('B', 'stopped'), mk('C', 'stopped')];
  const d = desired('A', 'B', 'C');
  assert.deepEqual(starts(accounts, d), ['A']);
  accounts[0].phase = 'queue';
  assert.deepEqual(starts(accounts, d), [], 'B blocked while A is in queue');
  accounts[0].phase = 'main';
  assert.deepEqual(starts(accounts, d), ['B'], 'A in main: B may queue');
  accounts[1].phase = 'queue';
  assert.deepEqual(starts(accounts, d), [], 'C blocked while B queues');
  accounts[1].phase = 'main';
  assert.deepEqual(starts(accounts, d), [], 'A+B main: C stays queued locally');
});

test('disconnect from main frees a slot for the next desired account', () => {
  const accounts = [mk('A', 'main'), mk('B', 'main'), mk('C', 'stopped')];
  const d = desired('A', 'B', 'C');
  // B crashes and is backing off; C is next and not blocked.
  accounts[1].phase = 'disconnected';
  accounts[1].retryAt = T0 + 5000;
  assert.deepEqual(starts(accounts, d, T0 + 100), ['C']);
  // C's launch now occupies the login slot; B's retry must wait for C to finish.
  accounts[2].phase = 'launching';
  assert.deepEqual(starts(accounts, d, T0 + 6000), [], 'B retry waits while C launches');
  accounts[2].phase = 'main';
  assert.deepEqual(starts(accounts, d, T0 + 6000), [], 'A+C main: B waits');
});

test('if the main account disconnects while another keeps queueing, the next waits for the queue slot', () => {
  const accounts = [mk('A', 'main'), mk('B', 'queue'), mk('C', 'stopped')];
  const d = desired('A', 'B', 'C');
  accounts[0].phase = 'disconnected';
  accounts[0].retryAt = T0 + 5000;
  // B still occupies the login/queue slot -> no new login attempt even though main is free.
  assert.deepEqual(starts(accounts, d, T0 + 100), []);
  accounts[1].phase = 'main';
  assert.deepEqual(starts(accounts, d, T0 + 200), ['C']);
});

test('backoff: a failed desired account does not restart before retryAt; later targets may use a free slot', () => {
  const d = desired('A', 'B');
  const at = (now, bPhase = 'stopped') => starts([mk('A', 'error', { retryAt: T0 + 5000 }), mk('B', bPhase)], d, now);

  assert.deepEqual(at(T0), ['B'], 'A is backing off: B takes the free slot');
  assert.deepEqual(at(T0 + 4999), ['B'], 'A not due yet: B starts');
  assert.deepEqual(at(T0 + 5000), ['A'], 'A due and first in desired order: A starts');
  // If B is still occupying the login slot when A becomes due, nothing starts.
  assert.deepEqual(at(T0 + 6000, 'queue'), []);
  // Once B enters main, A may start (main=1, login=0).
  assert.deepEqual(at(T0 + 6000, 'main'), ['A']);
});

test('a lone backing-off account never starts before retryAt', () => {
  const d = desired('A');
  const at = (now) => starts([mk('A', 'error', { retryAt: T0 + 5000 })], d, now);
  assert.deepEqual(at(T0 + 100), []);
  assert.deepEqual(at(T0 + 4999), []);
  assert.deepEqual(at(T0 + 5000), ['A']);
});

test('bot-limited accounts (autoRetry=false) are never auto-started even when a slot is free', () => {
  const accounts = [mk('A', 'error', { autoRetry: false, retryAt: T0 + 300000 }), mk('B', 'stopped')];
  const d = desired('A', 'B');
  assert.deepEqual(starts(accounts, d, T0), ['B']);
  assert.deepEqual(starts([accounts[0]], desired('A'), T0), []);
  assert.deepEqual(starts([accounts[0]], desired('A'), T0 + 1000000), []);
  // Explicit start re-enables autoRetry and sets retryAt = blockedUntil.
  const rearmed = mk('A', 'error', { autoRetry: true, retryAt: T0 + 300000 });
  assert.deepEqual(starts([rearmed], desired('A'), T0 + 1000), []);
  assert.deepEqual(starts([rearmed], desired('A'), T0 + 300000), ['A']);
});

test('disabled accounts are skipped', () => {
  const accounts = [mk('A', 'stopped', { enabled: false }), mk('B', 'stopped')];
  assert.deepEqual(starts(accounts, desired('A', 'B')), ['B']);
});

test('an account already active is never started twice (idempotent start)', () => {
  const accounts = [mk('A', 'main'), mk('B', 'queue')];
  assert.deepEqual(starts(accounts, desired('A', 'B', 'A')), []);
});

test('nextRetryDelay grows exponentially and is capped', () => {
  const retry = { initialMs: 5000, maxMs: 60000 };
  assert.equal(nextRetryDelay(1, retry), 5000);
  assert.equal(nextRetryDelay(2, retry), 10000);
  assert.equal(nextRetryDelay(3, retry), 20000);
  assert.equal(nextRetryDelay(4, retry), 40000);
  assert.equal(nextRetryDelay(5, retry), 60000);
  assert.equal(nextRetryDelay(50, retry), 60000);
  assert.equal(nextRetryDelay(1, { initialMs: 0, maxMs: 1000 }), 0);
});
