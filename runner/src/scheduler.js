// Pure scheduling rules for the 2b2t.xin per-IP limits.
//
// 2b2t.xin allows at most:
//   - 1 account on the login/queue server (the "login/queue slot"), and
//   - 2 accounts on the main server.
//
// A login/queue attempt is started only when the login/queue slot is free and
// the main slot count leaves room for the account that would eventually reach
// main: login === 0 && main < maxMain (for maxLogin === 1).
//
// Example (A, B, C desired in this order):
//   A launching/logging in/queued -> A occupies the login slot, B waits
//   A in main                     -> B may log in/queue
//   A+B in main                   -> C waits
//   A or B leaves main            -> C starts its login/queue attempt
//
// Runner phase -> slot:
//   launching, connecting, login, register, compass, queue -> login slot
//   main                                                   -> main slot
//   stopped, disconnected, error                           -> no slot
//
// "queue" in the state snapshot is the subset of the login slot that is
// currently in the queue phase; `login` counts all accounts occupying the
// login/queue slot.

export const LOGIN_SLOT_PHASES = new Set(['launching', 'connecting', 'login', 'register', 'compass', 'queue']);
export const MAIN_PHASES = new Set(['main']);
export const ACTIVE_PHASES = new Set([...LOGIN_SLOT_PHASES, ...MAIN_PHASES]);

export function slotOfPhase(phase) {
  if (MAIN_PHASES.has(phase)) return 'main';
  if (LOGIN_SLOT_PHASES.has(phase)) return 'login';
  return null;
}

export function isActivePhase(phase) {
  return ACTIVE_PHASES.has(phase);
}

export function computeSlots(accounts, limits = {}) {
  const maxLogin = Math.max(1, Number(limits.maxLogin) || 1);
  const maxMain = Math.max(1, Number(limits.maxMain) || 2);
  const slots = { login: 0, queue: 0, main: 0, maxLogin, maxMain };
  for (const acc of accounts || []) {
    if (!acc) continue;
    if (acc.phase === 'main') {
      slots.main += 1;
    } else if (LOGIN_SLOT_PHASES.has(acc.phase)) {
      slots.login += 1;
      if (acc.phase === 'queue') slots.queue += 1;
    }
  }
  return slots;
}

/**
 * True when a new login/queue attempt may be launched right now.
 * Requires: nobody in queue, the login/queue slot free, and the main+login
 * total still below maxMain (so the new account can eventually enter main).
 */
export function canStartLogin(slots) {
  if (!slots) return false;
  if (slots.queue !== 0) return false;
  if (slots.login >= slots.maxLogin) return false;
  if (slots.main + slots.login >= slots.maxMain) return false;
  return true;
}

/**
 * Choose which desired accounts should be launched now. Pure; the caller
 * marks the returned accounts as `launching` before the next call.
 *
 * @param {object} input
 * @param {{accountId:string,target?:string}[]} input.desired ordered desired list
 * @param {object[]} input.accounts runtime records (id, phase, enabled, autoRetry, retryAt)
 * @param {number} input.now epoch ms
 * @param {{maxLogin?:number,maxMain?:number}} input.limits
 * @returns {string[]} account ids to start (in order)
 */
export function chooseStarts({ desired, accounts, now, limits = {} }) {
  const list = accounts || [];
  const byId = new Map(list.map((a) => [a.id, a]));
  const slots = computeSlots(list, limits);
  const starts = [];
  for (const d of desired || []) {
    const acc = byId.get(d.accountId);
    if (!acc) continue;
    if (acc.enabled === false) continue;
    if (ACTIVE_PHASES.has(acc.phase)) continue;
    if (acc.autoRetry === false) continue;
    if (acc.retryAt != null) {
      const t = typeof acc.retryAt === 'number' ? acc.retryAt : Date.parse(acc.retryAt);
      if (Number.isFinite(t) && t > now) continue;
    }
    if (!canStartLogin(slots)) break;
    starts.push(acc.id);
    // Hypothetically mark as launching: it now occupies the login slot.
    slots.login += 1;
    if (!canStartLogin(slots)) break;
  }
  return starts;
}

/**
 * Exponential retry backoff. attempts is the number of consecutive failed
 * launch attempts (1-based after the first failure).
 */
export function nextRetryDelay(attempts, retry = {}) {
  const rawInitial = Number(retry.initialMs);
  const initial = Math.max(0, Number.isFinite(rawInitial) ? rawInitial : 5000);
  const rawMax = Number(retry.maxMs);
  const max = Math.max(initial, Number.isFinite(rawMax) ? rawMax : 60000);
  const n = Math.max(1, Number(attempts) || 1);
  return Math.min(max, initial * 2 ** (n - 1));
}
