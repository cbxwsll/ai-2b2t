/** Tool definitions and handlers for the ai-2b2t Host plugin. */

import { Ai2b2tError, createHubClient, hintFor } from './hub.js';

/** Declarative only; DSH uses it for policy/UI hints, not for enforcement. */
const TOOL_TIMEOUT_MS = 900_000;

const MAX_CHAT_COUNT = 50;
const STEP_STATUSES = ['pending', 'in_progress', 'done', 'blocked'];
const ROLES = ['owner', 'primary', 'alt'];
const CONTAINER_OPS = ['open', 'close', 'click', 'deposit', 'withdraw'];
const ACTIONS = [
  'chat', 'command', 'move', 'move_player', 'look_at', 'look_angles',
  'dig', 'place', 'use', 'use_on', 'select', 'attack', 'interact',
  'inventory', 'container', 'drop', 'pickup', 'respawn', 'disconnect',
  'quit', 'sneak', 'sprint', 'hotbar', 'raycast', 'animation',
  'run_internal', 'mcp', 'wait',
];

export const TOOL_NAMES = [
  'ai2b2t_status',
  'ai2b2t_start',
  'ai2b2t_stop',
  'ai2b2t_observe',
  'ai2b2t_action',
  'ai2b2t_batch',
  'ai2b2t_macro',
  'ai2b2t_travel',
  'ai2b2t_plan',
  'ai2b2t_memory',
  'ai2b2t_waypoints',
  'ai2b2t_accounts',
  'ai2b2t_job',
];

const TARGET_DESCRIPTION = 'Role name (primary = 主号 BotPrimary, owner = 大号 BotOwner, alt = 小号), account id, or exact account name.';
const WAIT_DESCRIPTION = 'How long to wait for the runner to answer, in milliseconds (1000-45000). Longer work returns {pending:true, jobId} instead of blocking.';

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function clampInt(value, min, max, fallback) {
  const number = typeof value === 'number'
    ? value
    : typeof value === 'string' && value.trim() !== ''
      ? Number(value)
      : Number.NaN;
  if (!Number.isFinite(number)) return fallback;
  return Math.min(max, Math.max(min, Math.round(number)));
}

function invalid(message, hint) {
  return new Ai2b2tError('invalid_arguments', message, hint);
}

function requireString(value, field, { allowEmpty = false } = {}) {
  if (typeof value !== 'string') throw invalid(`${field} must be a string.`);
  const trimmed = value.trim();
  if (!allowEmpty && !trimmed) throw invalid(`${field} must not be empty.`);
  return trimmed;
}

function optionalString(value, field) {
  if (value === undefined || value === null) return value;
  if (typeof value !== 'string') throw invalid(`${field} must be a string.`);
  return value;
}

/** Drop secret-looking fields and return lossless JSON. */
const SECRET_KEY = /^(?:password|passwd|pwd|passphrase)$/i;

function stripSecrets(value) {
  if (Array.isArray(value)) return value.map(stripSecrets);
  if (value && typeof value === 'object') {
    const out = {};
    for (const [key, inner] of Object.entries(value)) {
      if (SECRET_KEY.test(key)) continue;
      out[key] = stripSecrets(inner);
    }
    return out;
  }
  return value;
}

function toCanonical(value) {
  const clean = stripSecrets(value === undefined ? { ok: true } : value);
  return JSON.parse(JSON.stringify(clean));
}

function jsonOutput(value) {
  let text;
  try {
    text = JSON.stringify(value, null, 2);
  } catch {
    text = String(value);
  }
  if (text === undefined) text = 'null';
  const max = 60_000;
  if (text.length > max) text = `${text.slice(0, max)}\n… [output truncated; ${text.length - max} characters omitted]`;
  return [{ type: 'text', text }];
}

/**
 * Raw JSON-Schema tool: DSH does not validate raw tool input, so handlers own
 * all argument checks. Expected failures become compact {ok:false,error,hint}
 * values instead of stack traces.
 */
function rawTool({ name, description, parameters, execute }) {
  return {
    name,
    description,
    parameters,
    output: {
      schema: { type: 'object' },
      render: (_args, value) => jsonOutput(value),
    },
    timeoutMs: TOOL_TIMEOUT_MS,
    async execute(args, exec) {
      const input = isPlainObject(args) ? args : {};
      try {
        return toCanonical(await execute(input, exec));
      } catch (error) {
        if (error instanceof Ai2b2tError) {
          return toCanonical({
            ok: false,
            error: { code: error.code, message: error.message },
            ...(error.hint ? { hint: error.hint } : {}),
          });
        }
        throw error;
      }
    },
  };
}

function resolveTargets(args) {
  const list = [];
  if (args.targets !== undefined && args.targets !== null) {
    if (!Array.isArray(args.targets)) throw invalid('targets must be an array of strings.');
    for (const item of args.targets) {
      if (typeof item !== 'string' || !item.trim()) throw invalid('Each entry in targets must be a non-empty string.');
      list.push(item.trim());
    }
  }
  if (args.target !== undefined && args.target !== null) {
    if (typeof args.target !== 'string' || !args.target.trim()) throw invalid('target must be a non-empty string.');
    list.push(args.target.trim());
  }
  return [...new Set(list)];
}

function publicAccounts(accounts) {
  return (Array.isArray(accounts) ? accounts : []).map((account) => ({
    id: account.id ?? null,
    name: account.name ?? null,
    role: account.role ?? null,
    enabled: account.enabled !== false,
    registered: account.registered === true,
    ...(account.autoRegister === true ? { autoRegister: true } : {}),
    ...(typeof account.note === 'string' && account.note ? { note: account.note } : {}),
  }));
}

function compactJob(job) {
  if (!isPlainObject(job)) return job ?? null;
  return {
    id: job.id ?? null,
    method: job.method ?? null,
    status: job.status ?? null,
    startedAt: job.startedAt ?? null,
    ...(job.finishedAt ? { finishedAt: job.finishedAt } : {}),
  };
}

function compactRunnerAccount(account) {
  const out = {
    id: account.id ?? null,
    name: account.name ?? null,
    role: account.role ?? null,
    phase: account.phase ?? null,
    running: account.running === true,
    server: account.server ?? null,
  };
  if (account.queuePosition !== null && account.queuePosition !== undefined) out.queuePosition = account.queuePosition;
  if (account.lastError) out.lastError = account.lastError;
  if (account.jobId) out.jobId = account.jobId;
  return out;
}

/** Compact a RunnerState snapshot; marks snapshots the hub kept after disconnect. */
function compactRunnerState(state) {
  const online = state.online !== false;
  return {
    online,
    ...(online ? {} : { stale: true }),
    name: isPlainObject(state.runner) ? state.runner.name ?? null : null,
    version: isPlainObject(state.runner) ? state.runner.version ?? null : null,
    updatedAt: state.updatedAt ?? null,
    desired: Array.isArray(state.desired) ? state.desired : [],
    slots: isPlainObject(state.slots) ? state.slots : null,
    activeAccountId: state.activeAccountId ?? null,
    accounts: (Array.isArray(state.accounts) ? state.accounts : []).map(compactRunnerAccount),
  };
}

function summarizePlan(plan) {
  if (!isPlainObject(plan)) return null;
  const steps = Array.isArray(plan.steps) ? plan.steps : [];
  const counts = { total: steps.length, done: 0, inProgress: 0, pending: 0, blocked: 0 };
  for (const step of steps) {
    if (step?.status === 'done') counts.done += 1;
    else if (step?.status === 'in_progress') counts.inProgress += 1;
    else if (step?.status === 'blocked') counts.blocked += 1;
    else counts.pending += 1;
  }
  return {
    goal: plan.goal ?? null,
    currentStepId: plan.currentStepId ?? null,
    nextStep: plan.nextStep ?? null,
    counts,
    updatedAt: plan.updatedAt ?? null,
    updatedBy: plan.updatedBy ?? null,
  };
}

function pendingResponse(jobId, extra = {}) {
  return {
    ok: true,
    pending: true,
    ...(jobId ? { jobId } : {}),
    ...extra,
    hint: jobId
      ? `The request is still running on the runner. Call ai2b2t_job with jobId "${jobId}" after a short wait to get the status and result.`
      : 'The request is still running on the runner. Call ai2b2t_status or ai2b2t_job to check progress.',
  };
}

function validateSteps(steps) {
  if (!Array.isArray(steps)) throw invalid('steps must be an array of {id, title, status, note?}.');
  if (steps.length > 200) throw invalid('steps may contain at most 200 entries.');
  const ids = new Set();
  return steps.map((step, index) => {
    if (!isPlainObject(step)) throw invalid(`steps[${index}] must be an object.`);
    if (typeof step.id !== 'string' || !step.id.trim()) throw invalid(`steps[${index}].id must be a non-empty string.`);
    if (typeof step.title !== 'string' || !step.title.trim()) throw invalid(`steps[${index}].title must be a non-empty string.`);
    if (!STEP_STATUSES.includes(step.status)) throw invalid(`steps[${index}].status must be one of: ${STEP_STATUSES.join(', ')}.`);
    if (step.note !== undefined && typeof step.note !== 'string') throw invalid(`steps[${index}].note must be a string when provided.`);
    if (ids.has(step.id)) throw invalid(`Duplicate step id "${step.id}".`);
    ids.add(step.id);
    return { id: step.id, title: step.title, status: step.status, ...(step.note !== undefined ? { note: step.note } : {}) };
  });
}

function validateActionExtras(action, rest) {
  const needString = (field, { allowEmpty = false } = {}) => {
    if (typeof rest[field] !== 'string' || (!allowEmpty && !rest[field].trim())) {
      throw invalid(`action "${action}" requires a non-empty string "${field}".`);
    }
  };
  const needPoint = () => {
    for (const axis of ['x', 'y', 'z']) {
      if (typeof rest[axis] !== 'number' || !Number.isFinite(rest[axis])) {
        throw invalid(`action "${action}" requires finite numeric x, y, and z.`);
      }
    }
  };
  switch (action) {
    case 'chat':
      needString('message');
      break;
    case 'command':
      needString('command');
      break;
    case 'run_internal':
      needString('command');
      break;
    case 'move':
    case 'dig':
    case 'place':
    case 'use_on':
    case 'look_at':
      needPoint();
      break;
    case 'move_player':
      needString('player');
      break;
    case 'look_angles':
      for (const field of ['yaw', 'pitch']) {
        if (typeof rest[field] !== 'number' || !Number.isFinite(rest[field])) {
          throw invalid('action "look_angles" requires finite numeric yaw and pitch.');
        }
      }
      break;
    case 'mcp': {
      needString('tool');
      if (rest.args !== undefined && !isPlainObject(rest.args)) throw invalid('action "mcp" expects args to be an object.');
      break;
    }
    case 'wait':
      if (typeof rest.ms !== 'number' || !Number.isFinite(rest.ms) || rest.ms < 0) {
        throw invalid('action "wait" requires a non-negative numeric ms.');
      }
      break;
    case 'sneak':
    case 'sprint':
      if (typeof rest.enabled !== 'boolean') throw invalid(`action "${action}" requires boolean enabled.`);
      break;
    case 'container': {
      const op = rest.op ?? rest.containerAction ?? rest.operation ?? rest.container_action ?? rest.subaction;
      if (op !== undefined && !CONTAINER_OPS.includes(op)) {
        throw invalid(`container op must be one of: ${CONTAINER_OPS.join(', ')}.`);
      }
      break;
    }
    default:
      break;
  }
}

function actionResult(action, result) {
  if (!isPlainObject(result)) return { ok: true, action, result: result ?? null };
  if (result.ok === false) {
    const error = isPlainObject(result.error)
      ? result.error
      : { code: 'action_failed', message: typeof result.message === 'string' ? result.message : 'The runner reported the action failed.' };
    return {
      ok: false,
      action,
      error: { code: error.code ?? 'action_failed', message: error.message ?? 'The runner reported the action failed.' },
      ...(result.note ? { note: result.note } : {}),
      ...(result.result !== undefined ? { result: result.result } : {}),
    };
  }
  const { ok: _ok, ...rest } = result;
  return { ok: true, action, ...rest };
}

function batchResult(result, settings) {
  if (!isPlainObject(result)) return { ok: true, steps: [], stoppedEarly: false, result: result ?? null };
  const out = {
    ok: result.ok !== false,
    steps: Array.isArray(result.steps) ? result.steps : [],
    stoppedEarly: result.stoppedEarly === true,
    ...(result.error !== undefined ? { error: result.error } : {}),
    ...(result.note !== undefined ? { note: result.note } : {}),
  };
  if (out.ok === false && isPlainObject(result.error) && typeof result.error.code === 'string') {
    const hint = hintFor(result.error.code, settings);
    if (hint) out.hint = hint;
  }
  return out;
}

function macroResult(name, result, settings) {
  if (!isPlainObject(result)) return { ok: true, macro: name, result: result ?? null };
  const ok = result.ok !== false;
  const { ok: _ok, name: _name, ...rest } = result;
  const out = { ok, macro: name, ...rest };
  if (ok === false && isPlainObject(result.error) && typeof result.error.code === 'string') {
    const hint = hintFor(result.error.code, settings);
    if (hint) out.hint = hint;
  }
  return out;
}

function jobView(job) {
  const out = {
    id: job.id ?? null,
    method: job.method ?? null,
    status: job.status ?? null,
    startedAt: job.startedAt ?? null,
    ...(job.finishedAt ? { finishedAt: job.finishedAt } : {}),
  };
  if (job.result !== undefined) {
    const isRunnerState = (job.method === 'start' || job.method === 'stop')
      && isPlainObject(job.result)
      && Array.isArray(job.result.accounts)
      && Array.isArray(job.result.desired);
    out.result = isRunnerState ? compactRunnerState(job.result) : job.result;
  }
  if (job.error !== undefined) out.error = job.error;
  return out;
}

/**
 * Build the eleven ai2b2t tools.
 * @param {{readSettings: () => {hubUrl: string, agentToken: string, deviceName: string, requestTimeoutMs: number, macroTimeoutMs: number}}} options
 */
export function createTools({ readSettings }) {
  if (typeof readSettings !== 'function') throw new TypeError('createTools requires readSettings()');

  /** Bind one hub client to the current (volatile) configuration snapshot. */
  function openHub() {
    const settings = readSettings();
    return { settings, client: createHubClient(settings) };
  }

  async function rpc(client, settings, exec, method, params, waitMs) {
    const ms = clampInt(waitMs, 1000, 180000, 30000);
    const timeoutMs = Math.max(settings.requestTimeoutMs, ms + 10_000);
    const data = await client.post('/rpc', { method, params, waitMs: ms }, { timeoutMs, signal: exec?.signal });
    return { pending: data.pending === true, jobId: data.jobId, result: data.result };
  }

  return [
    rawTool({
      name: 'ai2b2t_status',
      description: 'Show the ai2b2t cloud state: plan summary, whether the PC runner is online, accounts and bot phases, and active jobs. Always safe to call; call it first for any 2b2t.xin request and before starting the bot. It never starts anything, and it still returns the cloud plan and accounts when the runner is offline. Pass includePlan:true to get the full plan steps.',
      parameters: {
        type: 'object',
        properties: {
          includePlan: { type: 'boolean', description: 'Include the full plan (goal, notes, complete steps array) instead of the compact summary (default false).' },
        },
        additionalProperties: false,
      },
      async execute(args, exec) {
        const { settings, client } = openHub();
        const state = await client.get('/state', { signal: exec?.signal });
        const runner = isPlainObject(state.runner) ? state.runner : null;
        const online = runner ? runner.online !== false : false;
        const plan = isPlainObject(state.plan) ? state.plan : null;
        const runnerState = runner ? compactRunnerState(runner) : { online: false };
        const runnerAccounts = Array.isArray(runner?.accounts) ? runner.accounts : [];
        // Merge cloud account settings with live runner phase into one list, so
        // status does not repeat every account twice.
        const mergedAccounts = new Map();
        for (const account of publicAccounts(state.accounts)) {
          if (account.id) mergedAccounts.set(account.id, { ...account });
        }
        for (const account of runnerAccounts) {
          const compact = compactRunnerAccount(account);
          if (compact.id && mergedAccounts.has(compact.id)) {
            mergedAccounts.set(compact.id, { ...mergedAccounts.get(compact.id), ...compact });
          } else if (compact.id) {
            mergedAccounts.set(compact.id, compact);
          }
        }
        const activeJobs = (Array.isArray(state.jobs) ? state.jobs : [])
          .filter((job) => job && (job.status === 'pending' || job.status === 'running'))
          .slice(0, 5)
          .map(compactJob);
        delete runnerState.accounts;
        const out = {
          ok: true,
          hub: settings.hubUrl,
          serverTime: state.serverTime ?? null,
          runnerOnline: online,
          runner: runnerState,
          accounts: [...mergedAccounts.values()],
          plan: args.includePlan === true ? plan : summarizePlan(plan),
          jobs: activeJobs,
        };
        if (!online) {
          out.hint = 'The PC runner is offline, so bot accounts cannot be controlled; the cloud plan, memory, and accounts are still readable. Ask the user to start the ai-2b2t runner on the PC, then call ai2b2t_status again.';
        }
        return out;
      },
    }),

    rawTool({
      name: 'ai2b2t_start',
      description: "Start 2b2t.xin bot account(s) on the PC runner. Default target is 'primary' (主号 BotPrimary). Use 'owner' (大号 BotOwner) ONLY when the user explicitly asks to use the owner account; 'alt' for 小号. Role names, account ids, and exact account names are accepted. Call ONLY when the user explicitly asks the bot to start, play, or get online — never proactively, and never merely because the plugin is enabled or the runner is idle. The runner respects the 2b2t.xin limits (at most 1 login/queue and 2 main accounts per IP) and may queue for a long time. Waits up to waitMs for a useful state; if still running, returns {pending:true, jobId} — poll with ai2b2t_job or check ai2b2t_status.",
      parameters: {
        type: 'object',
        properties: {
          target: { type: 'string', description: TARGET_DESCRIPTION },
          targets: { type: 'array', items: { type: 'string' }, description: 'Several accounts to start at once. Omitted means primary; if target is also given, both are started.' },
          waitMs: { type: 'integer', minimum: 1000, maximum: 45000, description: 'How long to wait for the account to reach queue or main before returning a pending job (default 45000).' },
        },
        additionalProperties: false,
      },
      async execute(args, exec) {
        const { settings, client } = openHub();
        const targets = resolveTargets(args);
        if (targets.length === 0) targets.push('primary');
        const waitMs = clampInt(args.waitMs, 1000, 45000, 45000);
        const response = await rpc(client, settings, exec, 'start', { targets, waitMs }, waitMs);
        if (response.pending) return pendingResponse(response.jobId, { targets });
        const state = response.result;
        if (!isPlainObject(state)) return { ok: true, started: targets, runner: state ?? null };
        const out = { ok: true, started: targets, runner: compactRunnerState(state) };
        const accounts = Array.isArray(state.accounts) ? state.accounts : [];
        if (accounts.length > 0 && accounts.every((account) => account.phase !== 'main')) {
          out.hint = 'No account is in the main server yet. Queueing can take a while; check progress with ai2b2t_status or ai2b2t_observe.';
        }
        return out;
      },
    }),

    rawTool({
      name: 'ai2b2t_stop',
      description: "Stop one or more bot accounts and remove them from the runner's desired list. Defaults to all desired accounts. Use when the user says stop, log out, 下线, or to free a server-per-IP slot. This stops bot accounts, not the runner daemon. Safe to call when nothing is running; returns the resulting runner state.",
      parameters: {
        type: 'object',
        properties: {
          target: { type: 'string', description: TARGET_DESCRIPTION },
          targets: { type: 'array', items: { type: 'string' }, description: 'Several accounts to stop. Omitted means all desired accounts; if target is also given, both are stopped.' },
        },
        additionalProperties: false,
      },
      async execute(args, exec) {
        const { settings, client } = openHub();
        const targets = resolveTargets(args);
        const params = targets.length ? { targets } : {};
        const response = await rpc(client, settings, exec, 'stop', params, 20000);
        if (response.pending) return pendingResponse(response.jobId, { targets: targets.length ? targets : 'all' });
        const state = response.result;
        return {
          ok: true,
          targets: targets.length ? targets : 'all',
          runner: isPlainObject(state) ? compactRunnerState(state) : state ?? null,
        };
      },
    }),

    rawTool({
      name: 'ai2b2t_observe',
      description: 'Get one compact snapshot of a running bot account: phase/server, position, health/food, queue/login state, recent chat, recent private messages (default last 3), threats, recent damage, entities and active jobs. By default inventory and nearby players are NOT included (the old always-on output repeated too much); pass includeInventory:true and/or includePlayers:true when needed. Recent events are off by default (includeEvents:true for last 8). privateMessageCount/chatCount control how many; 0 omits. If the account is not running, returns a hint instead of failing. Uses a short wait; if the runner is busy the result may be {pending:true, jobId}.',
      parameters: {
        type: 'object',
        properties: {
          accountId: { type: 'string', description: 'Account id to observe (default: the runner\'s active account).' },
          includeInventory: { type: 'boolean', description: 'Include the inventory summary, hotbar, and offhand (default false).' },
          includePlayers: { type: 'boolean', description: 'Include nearby players with distances (default false).' },
          includeEvents: { type: 'boolean', description: 'Include recent player events (default false; last 8 when true).' },
          chatCount: { type: 'integer', minimum: 0, maximum: 50, description: 'Number of recent chat lines to include (default 10; 0 for none).' },
          privateMessageCount: { type: 'integer', minimum: 0, maximum: 50, description: 'Number of recent private messages to include (default 3; 0 for none).' },
        },
        additionalProperties: false,
      },
      async execute(args, exec) {
        const { settings, client } = openHub();
        const params = {};
        if (args.accountId !== undefined) params.accountId = requireString(args.accountId, 'accountId');
        if (args.includeInventory !== undefined) {
          if (typeof args.includeInventory !== 'boolean') throw invalid('includeInventory must be a boolean.');
          params.includeInventory = args.includeInventory;
        }
        if (args.includePlayers !== undefined) {
          if (typeof args.includePlayers !== 'boolean') throw invalid('includePlayers must be a boolean.');
          params.includePlayers = args.includePlayers;
        }
        if (args.includeEvents !== undefined) {
          if (typeof args.includeEvents !== 'boolean') throw invalid('includeEvents must be a boolean.');
          params.includeEvents = args.includeEvents;
        }
        if (args.chatCount !== undefined) params.chatCount = clampInt(args.chatCount, 0, MAX_CHAT_COUNT, 10);
        if (args.privateMessageCount !== undefined) params.privateMessageCount = clampInt(args.privateMessageCount, 0, 50, 3);
        const response = await rpc(client, settings, exec, 'observe', params, 20000);
        if (response.pending) return pendingResponse(response.jobId, { accountId: params.accountId ?? null });
        const observation = response.result;
        if (isPlainObject(observation)) {
          if (!isPlainObject(observation.account)) {
            return {
              ok: true,
              account: null,
              hint: typeof observation.hint === 'string' && observation.hint
                ? observation.hint
                : 'No bot account is running. Only if the user asked for the bot to play, start it with ai2b2t_start (default primary), then observe again.',
            };
          }
          return { ok: true, ...observation };
        }
        return { ok: true, observation: observation ?? null };
      },
    }),

    rawTool({
      name: 'ai2b2t_action',
      description: "Run one gameplay action on a running bot account through the runner. The account must be in the main server, except chat/command which also work on the login/queue server. Actions and their fields (pass fields beside 'action'): chat {message}, command {command}, move {x,y,z}, move_player {player}, dig {x,y,z, allowBase?}, place {x,y,z, allowBase?, allowOutsideBase?}, use {}, use_on {x,y,z}, select {slot|item}, attack {entityId|nearest|type|name?, allowPlayerAttack?}, interact {entityId}, inventory {search|inventoryId}, container {op:'open'|'close'|'click'|'deposit'|'withdraw', ...op fields}, drop {item,count?}, pickup {item}, respawn, disconnect, quit, look_at {x,y,z}, look_angles {yaw,pitch}, sneak {enabled}, sprint {enabled}, hotbar {slot}, raycast, animation, run_internal {command}, wait {ms}, or mcp {tool:'mcc_...', args, allowBase?, allowOutsideBase?, allowPublic?} to call any MCC tool. Safety: base blocks are protected unless the user asked for base work and you pass allowBase:true; surface/outside-base placement requires allowOutsideBase:true; dig/place in base without permission is refused. Chat: public chat is blocked (pass allowPublic:true only if the user explicitly asks); /tell to known players is private; never send base/pearl coordinates or secrets. For several steps use ai2b2t_batch; for multi-second work use ai2b2t_macro. Long calls may return {pending:true, jobId} — poll with ai2b2t_job.",
      parameters: {
        type: 'object',
        properties: {
          accountId: { type: 'string', description: 'Account id to act with (default: the runner\'s active account).' },
          action: { type: 'string', enum: ACTIONS, description: 'The action to run.' },
          waitMs: { type: 'integer', minimum: 1000, maximum: 45000, description: WAIT_DESCRIPTION },
          message: { type: 'string', description: 'chat: text to send; a leading / sends a command.' },
          command: { type: 'string', description: 'command / run_internal: command text.' },
          x: { type: 'number', description: 'move / dig / place / use_on / look_at: target x coordinate.' },
          y: { type: 'number', description: 'move / dig / place / use_on / look_at: target y coordinate.' },
          z: { type: 'number', description: 'move / dig / place / use_on / look_at: target z coordinate.' },
          player: { type: 'string', description: 'move_player: player name to walk to.' },
          yaw: { type: 'number', description: 'look_angles: yaw in degrees.' },
          pitch: { type: 'number', description: 'look_angles: pitch in degrees.' },
          slot: { type: 'integer', description: 'select / hotbar: hotbar slot 1-9.' },
          item: { type: 'string', description: 'select / drop / pickup: item name.' },
          count: { type: 'integer', description: 'drop / pickup: item count.' },
          entityId: { type: 'integer', description: 'attack / interact: entity id.' },
          nearest: { type: ['boolean', 'string'], description: 'attack: true or "player"/"entity" to target the nearest matching entity.' },
          radius: { type: 'number', description: 'attack / pickup: search radius in blocks.' },
          enabled: { type: 'boolean', description: 'sneak / sprint: true to enable, false to disable.' },
          ms: { type: 'integer', description: 'wait: milliseconds to wait.' },
          op: { type: 'string', enum: CONTAINER_OPS, description: 'container: operation to perform (open, close, click, deposit, withdraw).' },
          inventoryId: { type: 'string', description: 'container / inventory: container or inventory id.' },
          slotId: { type: 'integer', description: 'container click/deposit/withdraw: slot id.' },
          tool: { type: 'string', description: 'mcp: exact MCC tool name, e.g. mcc_move_to.' },
          args: { type: 'object', additionalProperties: true, description: 'mcp: arguments object for the MCC tool.' },
        },
        required: ['action'],
        additionalProperties: true,
      },
      async execute(args, exec) {
        const { settings, client } = openHub();
        const action = typeof args.action === 'string' ? args.action.trim() : '';
        if (!action) throw invalid('action is required.');
        if (!ACTIONS.includes(action)) {
          throw invalid(`Unsupported action "${action}". Supported: ${ACTIONS.join(', ')}.`, 'Use action "mcp" with {tool, args} to call any other MCC tool.');
        }
        const { accountId, action: _action, waitMs: rawWaitMs, ...rest } = args;
        validateActionExtras(action, rest);
        const params = { action, ...rest };
        if (accountId !== undefined && accountId !== null) params.accountId = requireString(accountId, 'accountId');
        const waitMs = clampInt(rawWaitMs, 1000, 45000, 30000);
        const response = await rpc(client, settings, exec, 'action', params, waitMs);
        if (response.pending) return pendingResponse(response.jobId, { action });
        const out = actionResult(action, response.result);
        if (out.ok === false && isPlainObject(out.error)) {
          const hint = hintFor(out.error.code, settings);
          if (hint) out.hint = hint;
        }
        return out;
      },
    }),

    rawTool({
      name: 'ai2b2t_batch',
      description: "Run a sequence of steps on one account inside the runner in a single call: the fastest way to do multi-step work. Each step is one of: {action:'chat', message:'...'} (any ai2b2t_action, with action-specific fields beside 'action'), {mcp:{tool:'mcc_...', args:{...}}}, {macro:{name:'goto', params:{x,y,z}}}, {wait:500}, or {wait_until:{condition:'position_near(0,64,0,2)', timeoutMs:10000}}. Steps run sequentially; the batch stops at the first error unless stopOnError:false. The account usually must be in the main server. Record the plan with ai2b2t_plan first. If the batch outlives waitMs (max 45000), it returns {pending:true, jobId} — poll with ai2b2t_job.",
      parameters: {
        type: 'object',
        properties: {
          accountId: { type: 'string', description: 'Account id to run the batch on (default: the runner\'s active account).' },
          steps: {
            type: 'array',
            description: 'Ordered steps, each an object of one form: {action, ...fields}, {mcp:{tool,args}}, {macro:{name,params}}, {wait:ms}, or {wait_until:{condition,timeoutMs,pollMs}}.',
            items: { type: 'object', additionalProperties: true },
          },
          stopOnError: { type: 'boolean', description: 'Stop at the first failed step (default true). Set false to continue after failures.' },
          waitMs: { type: 'integer', minimum: 1000, maximum: 45000, description: WAIT_DESCRIPTION },
        },
        required: ['steps'],
        additionalProperties: false,
      },
      async execute(args, exec) {
        const { settings, client } = openHub();
        if (!Array.isArray(args.steps) || args.steps.length === 0) {
          throw invalid('steps must be a non-empty array.', 'Use {action:...}, {mcp:{...}}, {macro:{...}}, {wait:ms}, or {wait_until:{...}} items.');
        }
        args.steps.forEach((step, index) => {
          if (!isPlainObject(step)) throw invalid(`steps[${index}] must be an object.`);
        });
        if (args.stopOnError !== undefined && typeof args.stopOnError !== 'boolean') throw invalid('stopOnError must be a boolean.');
        const params = { steps: args.steps, stopOnError: args.stopOnError !== false };
        if (args.accountId !== undefined && args.accountId !== null) params.accountId = requireString(args.accountId, 'accountId');
        const waitMs = clampInt(args.waitMs, 1000, 45000, 45000);
        params.waitMs = waitMs;
        const response = await rpc(client, settings, exec, 'batch', params, waitMs);
        if (response.pending) return pendingResponse(response.jobId, { steps: args.steps.length });
        return batchResult(response.result, settings);
      },
    }),

    rawTool({
      name: 'ai2b2t_macro',
      description: "Run a high-level macro on a running bot account: goto {x,y,z, near?, radius?} (walk there; if the exact path is unavailable it retries with an A* offset and stops at the nearest reachable standable position, default radius 2; pass near:false for an exact target), travel {x,y,z} (same nearby fallback; use ai2b2t_travel to block/sleep until arrival), mine {block,count,radius,timeoutMs, allowNearBase?, allowBase?}, follow {player,durationMs,distance}, combat {player|type|entityId,durationMs,radius, allowPlayerAttack?}, eat {untilFull}, equip {item,slot}, offhand {item}, auto_totem {enabled:true}, pearl {x,y,z}, pearl_go {name} (walk to a stored pearl point within 100 blocks and right-click its lever without breaking blocks), storage_scan {includeContents?, radius?, area?} (inspect/discover chests), storage_put {allowShulker?} (player inventory -> matching chests), storage_take {item,count?}, storage_rebalance {allowShulker?} (move misplaced items between reachable chests), or stop {} to cancel the account's current macro. Storage requires memory.storage {categories, chests:[{name,area,x,y,z,category}]} and the bot to stand within reach of the chests. Pass macro-specific fields in params. Mining/supply: default refuses to mine within 10,000 blocks of the base (pass allowNearBase:true only for deliberate local/base work); mining inside the base additionally requires allowBase:true. Combat against a player is refused unless they have hit the bot 3+ times/10-minute aggro, or you pass allowPlayerAttack:true after the user explicitly asks for PvP. Macros are long-running and cancellable with this tool (name:'stop') or ai2b2t_stop. Waits up to waitMs (default macroTimeoutMs, max 120000); if still running it returns {pending:true, jobId} — poll with ai2b2t_job. A cancelled macro may return {ok:false, stopped:true, error:{code:'cancelled'}} with partial progress.",
      parameters: {
        type: 'object',
        properties: {
          accountId: { type: 'string', description: 'Account id to run the macro on (default: the runner\'s active account).' },
          name: { type: 'string', description: 'Macro name: goto, mine, follow, combat, eat, equip, offhand, auto_totem, pearl, stop.' },
          params: { type: 'object', additionalProperties: true, description: 'Macro-specific parameters, e.g. {x,y,z} for goto, {block,count} for mine.' },
          waitMs: { type: 'integer', minimum: 1000, maximum: 120000, description: 'How long to wait for the macro before returning {pending:true, jobId}. Defaults to the plugin macroTimeoutMs (120000).' },
        },
        required: ['name'],
        additionalProperties: false,
      },
      async execute(args, exec) {
        const { settings, client } = openHub();
        const name = requireString(args.name, 'name');
        if (args.params !== undefined && !isPlainObject(args.params)) throw invalid('params must be an object when provided.');
        const maxWait = Math.min(Math.max(settings.macroTimeoutMs, 1000), 180000);
        const waitMs = clampInt(args.waitMs, 1000, maxWait, maxWait);
        const params = { name, waitMs };
        if (args.params !== undefined) params.params = args.params;
        if (args.accountId !== undefined && args.accountId !== null) params.accountId = requireString(args.accountId, 'accountId');
        const response = await rpc(client, settings, exec, 'macro', params, waitMs);
        if (response.pending) return pendingResponse(response.jobId, { macro: name });
        return macroResult(name, response.result, settings);
      },
    }),

    rawTool({
      name: 'ai2b2t_travel',
      description: "Travel (walk/path) to coordinates and wait until arrival or a problem, then wake the agent. Use this for long journeys instead of polling: the tool blocks while the bot travels and returns when it arrives, gets stuck/times out, dies or disconnects. The bot only uses MCC pathfinding and never breaks blocks. Use it only when the user asked the bot to go somewhere. If the wait limit is reached it returns {pending:true, jobId}; poll with ai2b2t_job. For elytra or other travel modes, use ai2b2t_macro instead.",
      parameters: {
        type: 'object',
        properties: {
          accountId: { type: 'string', description: 'Account id to travel with (default: the runner\'s active account).' },
          x: { type: 'number', description: 'Target x coordinate.' },
          y: { type: 'number', description: 'Target y coordinate.' },
          z: { type: 'number', description: 'Target z coordinate.' },
          timeoutMs: { type: 'integer', minimum: 5000, maximum: 840000, description: 'How long the runner may spend reaching the target (default 600000 = 10 minutes).' },
        },
        required: ['x', 'y', 'z'],
        additionalProperties: false,
      },
      async execute(args, exec) {
        const { settings, client } = openHub();
        const x = Number(args.x);
        const y = Number(args.y);
        const z = Number(args.z);
        if (![x, y, z].every(Number.isFinite)) throw invalid('x, y, and z must be finite numbers.');
        const timeoutMs = clampInt(args.timeoutMs, 5000, 840000, 600000);
        const params = { name: 'travel', params: { x, y, z, timeoutMs }, waitMs: 1000 };
        if (args.accountId !== undefined && args.accountId !== null) params.accountId = requireString(args.accountId, 'accountId');
        const response = await rpc(client, settings, exec, 'macro', params, 1000);
        if (!response.pending) return macroResult('travel', response.result, settings);
        const jobId = response.jobId;
        const deadline = Date.now() + timeoutMs + 30000;
        while (Date.now() < deadline) {
          await new Promise((resolve, reject) => {
            const timer = setTimeout(resolve, 2000);
            const onAbort = () => {
              clearTimeout(timer);
              reject(invalid('Travel wait was cancelled by the session.'));
            };
            if (exec?.signal) {
              if (exec.signal.aborted) onAbort();
              else exec.signal.addEventListener('abort', onAbort, { once: true });
            }
          });
          let data;
          try {
            data = await client.get(`/jobs/${encodeURIComponent(jobId)}`, { signal: exec?.signal });
          } catch (error) {
            if (error instanceof Ai2b2tError) throw error;
            continue;
          }
          const job = data?.job;
          if (!job) break;
          if (job.status === 'done') return macroResult('travel', job.result, settings);
          if (job.status === 'failed') {
            const error = isPlainObject(job.error) ? job.error : { code: 'travel_failed', message: 'Travel failed.' };
            const out = { ok: false, macro: 'travel', error: { code: error.code ?? 'travel_failed', message: error.message ?? 'Travel failed.' } };
            const hint = hintFor(out.error.code, settings);
            if (hint) out.hint = hint;
            return out;
          }
        }
        return pendingResponse(jobId, { travel: true });
      },
    }),

    rawTool({
      name: 'ai2b2t_plan',
      description: "Read or update the shared cloud task plan (goal, steps, current step, next step, notes) so any device can continue. Actions: get (returns the whole plan); set (update any of goal, steps, currentStepId, nextStep, notes; passing steps replaces the whole array, each step is {id, title, status:'pending'|'in_progress'|'done'|'blocked', note?}); step (update one step by stepId: status and/or note; status 'in_progress' makes it current, 'done' clears current when it was this step; pass nextStep to set the next action). Record a plan before multi-step tasks and update step status as you go. The hub stamps updatedAt and updatedBy from deviceName.",
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['get', 'set', 'step'], description: 'Operation to perform.' },
          goal: { type: 'string', description: 'set: overall goal text.' },
          steps: {
            type: 'array',
            description: 'set: replacement steps array.',
            items: {
              type: 'object',
              properties: {
                id: { type: 'string' },
                title: { type: 'string' },
                status: { type: 'string', enum: STEP_STATUSES },
                note: { type: 'string' },
              },
              required: ['id', 'title', 'status'],
              additionalProperties: false,
            },
          },
          currentStepId: { type: ['string', 'null'], description: 'set: id of the current step (null clears it).' },
          nextStep: { type: ['string', 'null'], description: 'set/step: what to do next (null clears it).' },
          notes: { type: 'string', description: 'set: free-form notes.' },
          stepId: { type: 'string', description: 'step: id of the step to update.' },
          status: { type: 'string', enum: STEP_STATUSES, description: 'step: new status for the step.' },
          note: { type: 'string', description: 'step: note for the step.' },
        },
        required: ['action'],
        additionalProperties: false,
      },
      async execute(args, exec) {
        const { settings, client } = openHub();
        const action = args.action;
        if (action === 'get') {
          const data = await client.get('/plan', { signal: exec?.signal });
          return { ok: true, plan: isPlainObject(data.plan) ? data.plan : null };
        }
        if (action === 'set') {
          const body = { updatedBy: settings.deviceName };
          let changed = 0;
          for (const field of ['goal', 'notes']) {
            if (args[field] === undefined) continue;
            if (typeof args[field] !== 'string') throw invalid(`${field} must be a string.`);
            body[field] = args[field];
            changed += 1;
          }
          for (const field of ['currentStepId', 'nextStep']) {
            if (args[field] === undefined) continue;
            if (args[field] !== null && typeof args[field] !== 'string') throw invalid(`${field} must be a string or null.`);
            body[field] = args[field];
            changed += 1;
          }
          if (args.steps !== undefined) {
            body.steps = validateSteps(args.steps);
            changed += 1;
          }
          if (changed === 0) throw invalid('Plan set needs at least one of: goal, steps, currentStepId, nextStep, notes.');
          const data = await client.post('/plan', body, { signal: exec?.signal });
          return { ok: true, plan: isPlainObject(data.plan) ? data.plan : null };
        }
        if (action === 'step') {
          const stepId = requireString(args.stepId, 'stepId');
          if (args.status !== undefined && !STEP_STATUSES.includes(args.status)) {
            throw invalid(`status must be one of: ${STEP_STATUSES.join(', ')}.`);
          }
          if (args.note !== undefined && typeof args.note !== 'string') throw invalid('note must be a string.');
          if (args.nextStep !== undefined && args.nextStep !== null && typeof args.nextStep !== 'string') throw invalid('nextStep must be a string or null.');
          if (args.status === undefined && args.note === undefined && args.nextStep === undefined) {
            throw invalid('Plan step needs at least one of: status, note, nextStep.');
          }
          const current = await client.get('/plan', { signal: exec?.signal });
          const plan = isPlainObject(current.plan) ? current.plan : {};
          const steps = Array.isArray(plan.steps) ? plan.steps : [];
          const index = steps.findIndex((step) => isPlainObject(step) && step.id === stepId);
          if (index < 0) {
            throw new Ai2b2tError(
              'step_not_found',
              `No step with id "${stepId}" in the cloud plan.`,
              steps.length
                ? `Available step ids: ${steps.map((step) => step?.id).filter(Boolean).join(', ')}.`
                : 'The plan has no steps; create them with ai2b2t_plan {action:"set", steps:[...]}.',
            );
          }
          const nextSteps = steps.map((step) => (isPlainObject(step) ? { ...step } : step));
          const updated = { ...nextSteps[index] };
          if (args.status !== undefined) updated.status = args.status;
          if (args.note !== undefined) updated.note = args.note;
          nextSteps[index] = updated;
          const body = { steps: nextSteps, updatedBy: settings.deviceName };
          if (args.status === 'in_progress') body.currentStepId = stepId;
          else if (args.status === 'done' && plan.currentStepId === stepId) body.currentStepId = null;
          if (args.nextStep !== undefined) body.nextStep = args.nextStep;
          const data = await client.post('/plan', body, { signal: exec?.signal });
          return {
            ok: true,
            updatedStep: { id: updated.id, title: updated.title ?? null, status: updated.status ?? null, ...(updated.note !== undefined ? { note: updated.note } : {}) },
            ...(body.currentStepId !== undefined ? { currentStepId: body.currentStepId } : {}),
            ...(body.nextStep !== undefined ? { nextStep: body.nextStep } : {}),
            plan: isPlainObject(data.plan) ? data.plan : null,
          };
        }
        throw invalid('action must be one of: get, set, step.');
      },
    }),

    rawTool({
      name: 'ai2b2t_memory',
      description: 'Read or update shared cloud key-value memory that persists across devices: waypoints, base coordinates, preferences, account notes. Actions: get (all memory), set (requires key and value; value is any JSON value), delete (requires key). Keep it small (200 KiB total). Use it for facts worth remembering between sessions.',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['get', 'set', 'delete'], description: 'Operation to perform.' },
          key: { type: 'string', description: 'Memory key, e.g. "base.home" or "waypoint.end_portal". Required for set and delete.' },
          value: {
            description: 'set: any JSON value to store under key (string, number, boolean, object, array, or null).',
            anyOf: [
              { type: 'string' }, { type: 'number' }, { type: 'boolean' },
              { type: 'object' }, { type: 'array' }, { type: 'null' },
            ],
          },
        },
        required: ['action'],
        additionalProperties: false,
      },
      async execute(args, exec) {
        const { settings, client } = openHub();
        if (args.action === 'get') {
          const data = await client.get('/memory', { signal: exec?.signal });
          return { ok: true, memory: isPlainObject(data.memory) ? data.memory : {} };
        }
        if (args.action === 'set') {
          const key = requireString(args.key, 'key');
          if (!Object.prototype.hasOwnProperty.call(args, 'value')) throw invalid('value is required for memory set (it may be null).');
          const data = await client.post('/memory', { set: { [key]: args.value }, updatedBy: settings.deviceName }, { signal: exec?.signal });
          return { ok: true, key, memory: isPlainObject(data.memory) ? data.memory : {} };
        }
        if (args.action === 'delete') {
          const key = requireString(args.key, 'key');
          const data = await client.post('/memory', { delete: [key], updatedBy: settings.deviceName }, { signal: exec?.signal });
          return { ok: true, key, deleted: true, memory: isPlainObject(data.memory) ? data.memory : {} };
        }
        throw invalid('action must be one of: get, set, delete.');
      },
    }),

    rawTool({
      name: 'ai2b2t_waypoints',
      description: 'Read and maintain the dedicated writable landmark/waypoint store (cloud memory.waypoints). The user\'s Xaero landmarks (基地, 临时物资存放带点, 烈焰人刷, 下道, 传送门, etc.) were imported; deathpoints are not included. Actions: list (optional query/dimension), get {name}, add {name,x,y,z,dimension?,note?,originalName?}, update {name, newName?, x?, y?, z?, dimension?, note?}, delete {name}. Names are unique; use the returned names. Never send waypoint coordinates in game chat; keep them in memory and use /tell only. Add/update/delete only when the user asks to record or change a landmark; do not invent coordinates.',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['list', 'get', 'add', 'update', 'delete'], description: 'Operation to perform.' },
          name: { type: 'string', description: 'Waypoint name. Required for get/update/delete; new unique name for add.' },
          newName: { type: 'string', description: 'update: optional new unique name.' },
          query: { type: 'string', description: 'list: optional text filter over name/originalName/note.' },
          dimension: { type: 'string', description: 'Dimension: minecraft:overworld | minecraft:the_nether | minecraft:the_end (or overworld/nether/end).' },
          x: { type: 'number', description: 'Block x coordinate (add/update).' },
          y: { type: 'number', description: 'Block y coordinate (add/update).' },
          z: { type: 'number', description: 'Block z coordinate (add/update).' },
          originalName: { type: 'string', description: 'add: original in-game name if different from the unique display name.' },
          note: { type: 'string', description: 'Optional note/description.' },
        },
        required: ['action'],
        additionalProperties: false,
      },
      async execute(args, exec) {
        const { settings, client } = openHub();
        const action = requireString(args.action, 'action');
        if (!['list', 'get', 'add', 'update', 'delete'].includes(action)) {
          throw invalid('action must be one of: list, get, add, update, delete.');
        }
        const readMemory = async () => {
          const data = await client.get('/memory', { signal: exec?.signal });
          return isPlainObject(data.memory) ? data.memory : {};
        };
        const writeWaypoints = async (waypoints) => {
          const data = await client.post('/memory', { set: { waypoints }, updatedBy: settings.deviceName }, { signal: exec?.signal });
          return isPlainObject(data.memory) ? data.memory : {};
        };
        const listWaypoints = (memory) => (Array.isArray(memory.waypoints) ? memory.waypoints.filter(isPlainObject) : []);
        const dimOf = (value) => {
          const raw = String(value ?? '').trim().toLowerCase();
          if (['overworld', '主世界', '0', 'minecraft:overworld'].includes(raw)) return 'minecraft:overworld';
          if (['nether', 'the_nether', '下界', '地狱', '-1', 'minecraft:the_nether'].includes(raw)) return 'minecraft:the_nether';
          if (['end', 'the_end', '末地', '1', 'minecraft:the_end'].includes(raw)) return 'minecraft:the_end';
          return String(value ?? '').trim() || 'minecraft:overworld';
        };
        const compact = (w) => ({
          name: w.name ?? null,
          originalName: w.originalName ?? w.name ?? null,
          x: w.x ?? null, y: w.y ?? null, z: w.z ?? null,
          dimension: w.dimension ?? 'minecraft:overworld',
          ...(w.note ? { note: w.note } : {}),
          ...(w.disabled === true ? { disabled: true } : {}),
        });
        const num = (value, field) => {
          const n = Number(value);
          if (!Number.isFinite(n)) throw invalid(`${field} must be a finite number.`);
          return Math.round(n);
        };
        if (action === 'list') {
          const memory = await readMemory();
          let items = listWaypoints(memory);
          const q = typeof args.query === 'string' ? args.query.trim().toLowerCase() : '';
          if (q) items = items.filter((w) => [w.name, w.originalName, w.note].some((v) => String(v ?? '').toLowerCase().includes(q)));
          if (args.dimension !== undefined) {
            const dim = dimOf(args.dimension);
            items = items.filter((w) => dimOf(w.dimension) === dim);
          }
          return { ok: true, count: items.length, waypoints: items.map(compact) };
        }
        if (action === 'get') {
          const name = requireString(args.name, 'name');
          const memory = await readMemory();
          const items = listWaypoints(memory);
          const exact = items.find((w) => w.name === name);
          if (exact) return { ok: true, waypoint: exact };
          const aliases = items.filter((w) => (w.originalName ?? w.name) === name);
          if (aliases.length === 1) return { ok: true, waypoint: aliases[0] };
          if (aliases.length > 1) {
            return { ok: true, ambiguous: true, matches: aliases.map(compact), hint: 'Multiple waypoints share that original name; use the full unique name.' };
          }
          throw new Ai2b2tError('waypoint_not_found', `No waypoint named "${name}".`, 'Call ai2b2t_waypoints {action:"list"} to see names.');
        }
        if (action === 'add') {
          const name = requireString(args.name, 'name');
          const memory = await readMemory();
          const items = listWaypoints(memory);
          const originalName = args.originalName === undefined ? name : requireString(args.originalName, 'originalName');
          if (items.some((w) => w.name === name || (w.originalName ?? w.name) === name || w.name === originalName || (w.originalName ?? w.name) === originalName)) {
            throw new Ai2b2tError('waypoint_exists', `A waypoint named "${name}" or "${originalName}" already exists.`, 'Use update to change it, or choose a unique name (including a unique originalName).');
          }
          const waypoint = {
            name,
            originalName,
            x: num(args.x, 'x'), y: num(args.y, 'y'), z: num(args.z, 'z'),
            dimension: dimOf(args.dimension),
            ...(typeof args.note === 'string' && args.note ? { note: args.note } : {}),
            source: 'ai',
          };
          items.push(waypoint);
          await writeWaypoints(items);
          return { ok: true, waypoint, count: items.length };
        }
        if (action === 'update') {
          const name = requireString(args.name, 'name');
          const memory = await readMemory();
          const items = listWaypoints(memory);
          const index = items.findIndex((w) => w.name === name);
          if (index < 0) throw new Ai2b2tError('waypoint_not_found', `No waypoint named "${name}".`, 'Call ai2b2t_waypoints {action:"list"} to see names.');
          const updated = { ...items[index] };
          let changed = 0;
          if (args.newName !== undefined) {
            const newName = requireString(args.newName, 'newName');
            if (newName !== name && items.some((w, i) => i !== index && (w.name === newName || (w.originalName ?? w.name) === newName))) {
              throw new Ai2b2tError('waypoint_exists', `A waypoint named "${newName}" already exists.`, 'Choose a unique name.');
            }
            updated.name = newName;
            changed += 1;
          }
          for (const field of ['x', 'y', 'z']) {
            if (args[field] !== undefined) { updated[field] = num(args[field], field); changed += 1; }
          }
          if (args.dimension !== undefined) { updated.dimension = dimOf(args.dimension); changed += 1; }
          if (args.note !== undefined) {
            if (typeof args.note !== 'string') throw invalid('note must be a string.');
            updated.note = args.note;
            changed += 1;
          }
          if (args.originalName !== undefined) {
            const originalName = requireString(args.originalName, 'originalName');
            if (items.some((w, i) => i !== index && ((w.originalName ?? w.name) === originalName || w.name === originalName))) {
              throw new Ai2b2tError('waypoint_exists', `A waypoint with original name "${originalName}" already exists.`, 'Choose a unique originalName, or omit it.');
            }
            updated.originalName = originalName;
            changed += 1;
          }
          if (changed === 0) throw invalid('update needs at least one of: newName, x, y, z, dimension, note, originalName.');
          items[index] = updated;
          await writeWaypoints(items);
          return { ok: true, waypoint: updated, count: items.length };
        }
        if (action === 'delete') {
          const name = requireString(args.name, 'name');
          const memory = await readMemory();
          const items = listWaypoints(memory);
          const next = items.filter((w) => w.name !== name);
          if (next.length === items.length) throw new Ai2b2tError('waypoint_not_found', `No waypoint named "${name}".`, 'Call ai2b2t_waypoints {action:"list"} to see names.');
          await writeWaypoints(next);
          return { ok: true, deleted: name, count: next.length };
        }
        throw invalid('action must be one of: list, get, add, update, delete.');
      },
    }),

    rawTool({
      name: 'ai2b2t_accounts',
      description: 'Manage the cloud account list (roles: owner 大号, primary 主号, alt 小号). Actions: list (public fields only), upsert (add or update; needs name and role; id required to update; password is write-only and required when adding, optional on update where omitting it keeps the existing password), delete (requires id). WARNING: changing accounts changes which accounts the bot can log in with; only upsert/delete when the user explicitly asks, and never invent a password. Passwords are never returned by this tool or the hub.',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['list', 'upsert', 'delete'], description: 'Operation to perform.' },
          id: { type: 'string', description: 'Account id. Required to update or delete; omitted when adding (the hub derives it from the role).' },
          name: { type: 'string', description: 'upsert: in-game account name.' },
          password: { type: 'string', description: 'upsert: write-only password. Required when adding; omit on update to keep the old password. Never returned.' },
          role: { type: 'string', enum: ROLES, description: 'upsert: owner (大号), primary (主号), or alt (小号).' },
          enabled: { type: 'boolean', description: 'upsert: whether the runner may log this account in.' },
          autoRegister: { type: 'boolean', description: 'upsert: let the bot /reg this account if it is not registered yet.' },
          note: { type: 'string', description: 'upsert: free-form note about the account.' },
        },
        required: ['action'],
        additionalProperties: false,
      },
      async execute(args, exec) {
        const { client } = openHub();
        if (args.action === 'list') {
          const data = await client.post('/accounts', { action: 'list' }, { signal: exec?.signal });
          return { ok: true, accounts: publicAccounts(data.accounts) };
        }
        if (args.action === 'upsert') {
          const account = {};
          if (args.id !== undefined && args.id !== null) account.id = requireString(args.id, 'id');
          account.name = requireString(args.name, 'name');
          if (!ROLES.includes(args.role)) throw invalid(`role must be one of: ${ROLES.join(', ')}.`);
          account.role = args.role;
          if (args.password !== undefined) {
            if (typeof args.password !== 'string' || args.password === '') {
              throw invalid('password must be a non-empty string when provided; omit it on update to keep the existing password.');
            }
            account.password = args.password;
          }
          if (!account.id && account.password === undefined) {
            throw invalid('password is required when adding a new account (no id given).', 'Ask the user for the password; never invent one. Passwords are write-only.');
          }
          for (const field of ['enabled', 'autoRegister']) {
            if (args[field] === undefined) continue;
            if (typeof args[field] !== 'boolean') throw invalid(`${field} must be a boolean.`);
            account[field] = args[field];
          }
          if (args.note !== undefined) {
            if (typeof args.note !== 'string') throw invalid('note must be a string.');
            account.note = args.note;
          }
          const data = await client.post('/accounts', { action: 'upsert', account }, { signal: exec?.signal });
          return {
            ok: true,
            accounts: publicAccounts(data.accounts),
            notice: 'Account saved. Passwords are write-only and are never returned; the new or changed account is used on the next ai2b2t_start.',
          };
        }
        if (args.action === 'delete') {
          const id = requireString(args.id, 'id');
          const data = await client.post('/accounts', { action: 'delete', id }, { signal: exec?.signal });
          return {
            ok: true,
            accounts: publicAccounts(data.accounts),
            notice: 'Account removed. If a bot was running with it, stop it with ai2b2t_stop.',
          };
        }
        throw invalid('action must be one of: list, upsert, delete.');
      },
    }),

    rawTool({
      name: 'ai2b2t_job',
      description: 'Poll a pending ai2b2t job by jobId to get its status and result, or list recent jobs when jobId is omitted. Call this after ai2b2t_start/ai2b2t_action/ai2b2t_batch/ai2b2t_macro/ai2b2t_observe returns {pending:true, jobId}; repeat while status is pending. When done, result contains what the original call would have returned; failed jobs include error.',
      parameters: {
        type: 'object',
        properties: {
          jobId: { type: 'string', description: 'Job id returned as {pending:true, jobId} by a previous call. Omit to list recent jobs.' },
        },
        additionalProperties: false,
      },
      async execute(args, exec) {
        const { client } = openHub();
        const jobId = args.jobId === undefined || args.jobId === null
          ? ''
          : typeof args.jobId === 'string' ? args.jobId.trim() : null;
        if (jobId === null) throw invalid('jobId must be a string.');
        if (jobId) {
          const data = await client.get(`/jobs/${encodeURIComponent(jobId)}`, { signal: exec?.signal });
          if (!isPlainObject(data.job)) {
            throw new Ai2b2tError('hub_bad_response', `The hub returned no job for id "${jobId}".`);
          }
          const out = { ok: true, job: jobView(data.job) };
          if (data.job.status === 'pending') {
            out.hint = 'The job is still running. Wait briefly and call ai2b2t_job again with the same jobId.';
          }
          return out;
        }
        const data = await client.get('/jobs', { signal: exec?.signal });
        const jobs = Array.isArray(data.jobs) ? data.jobs : [];
        return {
          ok: true,
          count: jobs.length,
          showing: Math.min(jobs.length, 20),
          jobs: jobs.slice(0, 20).map(compactJob),
          ...(jobs.length === 0 ? { hint: 'No recent jobs.' } : {}),
        };
      },
    }),
  ];
}
