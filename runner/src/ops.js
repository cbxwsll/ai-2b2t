// Runner-side operations shared by RPC handlers, actions, macros and batches:
// account gating, action/macro dispatch, sequential batches, wait_until, and
// compact observations.
import { RpcError, CancelledError, fail, isCancelled, errorToWire } from './errors.js';
import { executeAction, isSafeAction, ACTION_NAMES } from './actions.js';
import { executeMacro } from './macros.js';
import { buildObservation } from './observe.js';
import { isActivePhase } from './scheduler.js';
import { clamp, sleep, truncate } from './util.js';

const CONNECTED_PHASES = new Set(['login', 'register', 'compass', 'queue', 'main']);

function splitArgs(input) {
  const s = String(input ?? '');
  const out = [];
  let cur = '';
  let quote = null;
  let depth = 0;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '(') {
      depth++;
      cur += ch;
      continue;
    }
    if (ch === ')') {
      depth--;
      cur += ch;
      continue;
    }
    if (ch === ',' && depth === 0) {
      out.push(cur.trim());
      cur = '';
      continue;
    }
    cur += ch;
  }
  if (cur.trim() !== '' || out.length) out.push(cur.trim());
  return out;
}

export class RunnerOps {
  constructor({ runner, manager, config, logger, jobs }) {
    this.runner = runner;
    this.manager = manager;
    this.config = config;
    this.logger = logger;
    this.jobs = jobs;
  }

  async callTool(rec, tool, args, opts = {}) {
    return this.manager.callTool(rec, tool, args, opts);
  }

  isRunning(rec) {
    return !!(rec && rec.child && rec.child.exitCode === null && isActivePhase(rec.phase));
  }

  requireRunning(rec) {
    if (!rec) {
      throw fail(
        'account_not_running',
        'No account is running.',
        'Call start first (default target primary); status/observe show phases.'
      );
    }
    if (!this.isRunning(rec)) {
      const hint = rec.lastError
        ? `Last error: ${truncate(rec.lastError, 220)}. Call start to (re)start the account.`
        : 'Call start first; status/observe show phases.';
      throw fail('account_not_running', `Account ${rec.id} (${rec.name}) is not running (phase ${rec.phase}).`, hint);
    }
  }

  requireConnected(rec) {
    this.requireRunning(rec);
    const connected = CONNECTED_PHASES.has(rec.phase) && rec.stateData?.connected !== false;
    if (!connected) {
      throw fail(
        'account_offline',
        `Account ${rec.id} is not connected to the 2b2t.xin server yet (phase ${rec.phase}).`,
        'Wait a few seconds and observe again.'
      );
    }
  }

  requireMain(rec) {
    this.requireRunning(rec);
    if (rec.phase !== 'main') {
      const extra = rec.phase === 'queue' && rec.queuePosition != null ? `, queue position ${rec.queuePosition}` : '';
      throw fail(
        'not_in_main',
        `Account ${rec.id} is not on the main server (phase ${rec.phase}${extra}).`,
        'Wait until it reaches main (observe shows login/queue); `chat` and `command` work before main.'
      );
    }
  }

  checkAction(rec, action) {
    const a = String(action || '').trim();
    if (a === 'stop_macro' || a === 'stop') return;
    if (a === 'wait') {
      this.requireRunning(rec);
      return;
    }
    if (a === 'list_tools') {
      this.requireConnected(rec);
      return;
    }
    if (a === 'chat' || a === 'command') {
      this.requireConnected(rec);
      return;
    }
    this.requireMain(rec);
  }

  checkMacro(rec, name) {
    if (String(name) === 'stop') return;
    this.requireMain(rec);
  }

  checkBatch(rec) {
    this.requireRunning(rec);
  }

  async action(rec, name, params = {}, opts = {}) {
    const action = String(name || '').trim();
    if (!action) throw fail('bad_request', 'action is required.');
    this.checkAction(rec, action);
    return executeAction(this, rec, action, params, opts);
  }

  async macro(rec, name, params = {}, { signal } = {}) {
    const mname = String(name || '').trim();
    if (!mname) throw fail('bad_request', 'macro name is required.');
    if (mname === 'stop') {
      const accountId = rec?.id;
      const cancelled = accountId ? this.jobs.cancelAccount(accountId, 'macro_stop') : [];
      return {
        ok: true,
        stopped: cancelled.length > 0,
        jobId: cancelled[0]?.id ?? null,
        ...(cancelled.length ? {} : { note: 'No running macro/job for this account.' }),
      };
    }
    this.checkMacro(rec, mname);
    const policy = this.manager.policy;
    if (mname === 'mine') policy?.assertMine(rec, params);
    if (mname === 'combat' && params.player && params.allowPlayerAttack !== true) {
      const t = rec.stateData?.threats?.[String(params.player)];
      const hits = Number(t?.hits) || 0;
      const until = Number(t?.retaliateUntil) || 0;
      if (!(hits >= 3 && until > Date.now())) {
        throw fail(
          'player_not_threat',
          `Refusing to attack player ${params.player}: they have not hit the bot 3+ times.`,
          'Players are only attacked after 3+ hits and for 10 minutes. Pass allowPlayerAttack:true only when the user explicitly asks for PvP.'
        );
      }
    }
    const progress = {};
    try {
      const res = await executeMacro(this, rec, mname, params, { signal, progress });
      if (res && res.ok === false) return { name: mname, ...res };
      return { ok: true, name: mname, ...res };
    } catch (err) {
      if (isCancelled(err) || (signal && signal.aborted)) {
        return {
          ok: false,
          name: mname,
          stopped: true,
          ...progress,
          error: { code: 'cancelled', message: 'Macro stopped' },
        };
      }
      throw err;
    }
  }

  async observe(rec, params = {}, opts = {}) {
    return buildObservation(this, rec, { ...params, signal: opts.signal });
  }

  // ---------------------------------------------------------------- batch

  async batch(rec, steps, { signal, stopOnError = true } = {}) {
    this.checkBatch(rec);
    if (!Array.isArray(steps) || !steps.length) {
      throw fail('bad_request', 'batch.steps must be a non-empty array.');
    }
    if (steps.length > 200) throw fail('bad_request', 'batch.steps is limited to 200 steps.');
    const results = [];
    let stoppedEarly = false;
    let cancelled = false;

    for (let i = 0; i < steps.length; i++) {
      if (signal && signal.aborted) {
        cancelled = true;
        break;
      }
      const step = steps[i];
      const t0 = Date.now();
      let entry;
      try {
        let r;
        if (step && typeof step === 'object' && step.mcp && typeof step.mcp === 'object') {
          this.requireMain(rec);
          const tool = String(step.mcp.tool || '').trim();
          if (!/^mcc_[a-z0-9_]+$/i.test(tool)) {
            throw fail('bad_request', `Step ${i}: mcp.tool must be an MCC tool name like "mcc_move_to".`);
          }
          const args = step.mcp.args && typeof step.mcp.args === 'object' && !Array.isArray(step.mcp.args) ? step.mcp.args : {};
          const gp = this.manager.policy;
          if (gp) {
            if (tool === 'mcc_dig_block') gp.assertDig(rec, { ...args, allowBase: step.mcp.allowBase });
            else if (tool === 'mcc_place_block') gp.assertPlace(rec, { ...args, allowBase: step.mcp.allowBase, allowOutsideBase: step.mcp.allowOutsideBase });
            else if (tool === 'mcc_send_chat') gp.assertChat(rec, String(args.text ?? args.message ?? ''), { allowPublic: step.mcp.allowPublic === true });
          }
          const res = await this.callTool(rec, tool, args, { signal });
          r = { ok: true, result: res?.data ?? null, ...(res?.message ? { note: res.message } : {}) };
        } else if (step && typeof step === 'object' && step.macro && typeof step.macro === 'object') {
          const mname = String(step.macro.name || '').trim();
          if (mname === 'stop') {
            r = { ok: true, result: { stopped: false, note: 'macro stop inside a batch is a no-op' } };
          } else {
            this.checkMacro(rec, mname);
            const mp = step.macro.params && typeof step.macro.params === 'object' ? step.macro.params : {};
            r = await this.macro(rec, mname, mp, { signal });
            if (r && r.stopped) throw new CancelledError('Batch cancelled');
          }
        } else if (step && typeof step === 'object' && step.wait_until && typeof step.wait_until === 'object') {
          r = await this.waitUntil(rec, step.wait_until, { signal });
        } else if (step && typeof step === 'object' && step.wait !== undefined) {
          const ms = clamp(Number(step.wait) || 0, 0, 300000);
          await sleep(ms, signal);
          r = { ok: true, result: { waitedMs: ms } };
        } else if (step && typeof step === 'object' && step.action) {
          const params = { ...step };
          delete params.action;
          delete params.accountId;
          delete params.waitMs;
          r = await this.action(rec, String(step.action), params, { signal });
        } else {
          throw fail('bad_request', 'Unrecognized batch step. Use {action}, {mcp}, {macro}, {wait}, or {wait_until}.');
        }

        const ok = !(r && r.ok === false);
        entry = {
          index: i,
          ok,
          durationMs: Date.now() - t0,
          ...(r && r.result !== undefined ? { result: r.result } : {}),
          ...(r && r.note ? { note: r.note } : {}),
        };
        if (!ok) {
          entry.error = r && r.error ? r.error : { code: 'step_failed', message: 'Step reported failure' };
          if (r && r.name) entry.name = r.name;
        }
      } catch (err) {
        if (isCancelled(err) || (signal && signal.aborted)) {
          results.push({ index: i, ok: false, error: { code: 'cancelled', message: 'Batch cancelled' }, durationMs: Date.now() - t0 });
          cancelled = true;
          break;
        }
        entry = { index: i, ok: false, error: errorToWire(err), durationMs: Date.now() - t0 };
      }
      results.push(entry);
      if (!entry.ok && stopOnError) {
        stoppedEarly = true;
        break;
      }
    }

    if (cancelled) {
      return { ok: false, stoppedEarly: true, steps: results, error: { code: 'cancelled', message: 'Batch cancelled' } };
    }
    const allRan = results.length === steps.length;
    const ok = allRan && results.every((r) => r.ok);
    return { ok, steps: results, stoppedEarly: stoppedEarly || !allRan };
  }

  // ---------------------------------------------------------------- wait_until

  async waitUntil(rec, cond = {}, { signal } = {}) {
    const raw = String(cond.condition ?? '').trim();
    if (!raw) throw fail('bad_request', 'wait_until.condition is required.');
    const m = /^([a-zA-Z_]+)\s*\((.*)\)$/.exec(raw);
    const name = m ? m[1] : raw;
    const args = m ? splitArgs(m[2]) : [];
    const timeoutMs = clamp(Number(cond.timeoutMs ?? 10000) || 10000, 100, 900000);
    const pollMs = clamp(Number(cond.pollMs ?? 250) || 250, 50, 5000);
    const start = Date.now();
    const deadline = start + timeoutMs;
    let detail = null;
    for (;;) {
      if (signal && signal.aborted) throw new CancelledError();
      try {
        const ev = await this.evaluateCondition(rec, name, args, { signal });
        detail = ev.detail ?? null;
        if (ev.satisfied) {
          return { ok: true, result: { condition: raw, satisfied: true, waitedMs: Date.now() - start, ...(detail !== null ? { detail } : {}) } };
        }
      } catch (err) {
        if (isCancelled(err)) throw err;
        if (err instanceof RpcError && err.code === 'bad_request') throw err;
        detail = err && err.message ? err.message : String(err);
      }
      if (Date.now() >= deadline) {
        throw fail(
          'wait_timeout',
          `Condition "${raw}" was not satisfied within ${timeoutMs}ms.${detail !== null ? ` Last value: ${truncate(String(detail), 160)}` : ''}`,
          'Check observe; increase timeoutMs or adjust the condition.'
        );
      }
      await sleep(Math.min(pollMs, Math.max(20, deadline - Date.now())), signal);
    }
  }

  async evaluateCondition(rec, name, args, { signal } = {}) {
    const n = String(name).toLowerCase();
    if (n === 'phase') {
      const expected = String(args[0] ?? '').trim();
      if (!expected) throw fail('bad_request', 'phase(phase) needs a phase name, e.g. phase(main).');
      return { satisfied: rec.phase === expected, detail: rec.phase };
    }
    if (n === 'position_near') {
      const x = Number(args[0]);
      const y = Number(args[1]);
      const z = Number(args[2]);
      const dist = args[3] === undefined || args[3] === '' ? 2 : Number(args[3]);
      if (![x, y, z, dist].every(Number.isFinite)) {
        throw fail('bad_request', 'position_near(x,y,z,distance) needs 3 coordinates and an optional distance.');
      }
      let pos = rec.position;
      if (!pos && rec.phase === 'main') {
        try {
          const res = await this.callTool(rec, 'mcc_player_state', {}, { signal, timeoutMs: 5000 });
          this.manager.applyPlayerState(rec, res?.data || {});
          pos = rec.position;
        } catch (err) {
          if (isCancelled(err)) throw err;
        }
      }
      if (!pos) return { satisfied: false, detail: 'no position yet' };
      const d = Math.sqrt((pos.x - x) ** 2 + (pos.y - y) ** 2 + (pos.z - z) ** 2);
      return { satisfied: d <= dist, detail: { distance: Math.round(d * 100) / 100, position: pos } };
    }
    if (n === 'chat_contains') {
      const needle = args.join(',').trim();
      if (!needle) throw fail('bad_request', 'chat_contains(text) needs text to search for.');
      if (!this.manager.isMcpLikelyAvailable(rec)) return { satisfied: false, detail: 'account not connected yet' };
      try {
        const res = await this.callTool(rec, 'mcc_chat_history', { maxCount: 30, includeJson: false }, { signal, timeoutMs: 5000 });
        const entries = Array.isArray(res?.data?.entries) ? res.data.entries : [];
        this.manager.scanChatForWarnings(rec, entries);
        const lower = needle.toLowerCase();
        const hit = [...entries]
          .reverse()
          .find((e) => String(e.message ?? e.text ?? '').toLowerCase().includes(lower));
        return {
          satisfied: !!hit,
          detail: hit ? { kind: hit.kind, sender: hit.sender ?? null, text: String(hit.message ?? hit.text ?? '') } : `not seen in last ${entries.length} lines`,
        };
      } catch (err) {
        if (isCancelled(err)) throw err;
        return { satisfied: false, detail: err.message || String(err) };
      }
    }
    if (n === 'health_below' || n === 'health_above') {
      const threshold = Number(args[0]);
      if (!Number.isFinite(threshold)) throw fail('bad_request', `${n}(n) needs a numeric threshold.`);
      let health = rec.health;
      if (health === null || health === undefined) {
        if (this.manager.isMcpLikelyAvailable(rec)) {
          try {
            const res = await this.callTool(rec, 'mcc_player_state', {}, { signal, timeoutMs: 5000 });
            this.manager.applyPlayerState(rec, res?.data || {});
            health = rec.health;
          } catch (err) {
            if (isCancelled(err)) throw err;
          }
        }
      }
      if (health === null || health === undefined) return { satisfied: false, detail: 'health unknown' };
      return {
        satisfied: n === 'health_below' ? health < threshold : health > threshold,
        detail: { health, threshold },
      };
    }
    if (n === 'inventory_has') {
      const item = args[0];
      const count = args[1] === undefined || args[1] === '' ? 1 : Number(args[1]);
      if (!item || !Number.isFinite(count) || count <= 0) {
        throw fail('bad_request', 'inventory_has(item,count) needs an item name and optional count.');
      }
      if (!this.manager.isMcpLikelyAvailable(rec)) return { satisfied: false, detail: 'account not connected yet' };
      try {
        const res = await this.callTool(
          rec,
          'mcc_inventory_search',
          { query: String(item), maxCount: 200, exactMatch: true, includeContainers: false },
          { signal, timeoutMs: 6000 }
        );
        const matches = Array.isArray(res?.data?.matches) ? res.data.matches : [];
        const total = matches.reduce((sum, m) => sum + (Number(m.count) || 0), 0);
        return { satisfied: total >= count, detail: { item: String(item), found: total, need: count } };
      } catch (err) {
        if (isCancelled(err)) throw err;
        return { satisfied: false, detail: err.message || String(err) };
      }
    }
    throw fail(
      'bad_request',
      `Unknown wait_until condition "${name}".`,
      'Supported: phase(phase), position_near(x,y,z,distance), chat_contains(text), health_below(n), health_above(n), inventory_has(item,count).'
    );
  }
}

export { isSafeAction, ACTION_NAMES, splitArgs };
