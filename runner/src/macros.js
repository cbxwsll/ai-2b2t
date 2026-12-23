// High-level macros implemented on top of MCC MCP tools. Long-running and
// cancellable via the job AbortSignal. Macros throw RpcError for hard
// failures; cancellation is turned into a `stopped` result by RunnerOps.macro.
import { RpcError, fail, isCancelled } from './errors.js';
import { CancelledError } from './errors.js';
import { clamp, sleep, truncate } from './util.js';
import { resolveNearestEntity } from './actions.js';
import { executeStorageMacro } from './storage.js';

function abortCheck(signal) {
  if (signal && signal.aborted) throw new CancelledError();
}

function needNumber(params, key) {
  const n = Number(params[key]);
  if (params[key] === undefined || params[key] === null || params[key] === '' || !Number.isFinite(n)) {
    throw fail('bad_request', `Parameter "${key}" must be a number.`);
  }
  return n;
}

function requireString(params, key) {
  const v = params[key];
  if (v === undefined || v === null || String(v).trim() === '') {
    throw fail('bad_request', `Parameter "${key}" is required.`);
  }
  return String(v).trim();
}

function optNumber(params, key, fallback) {
  if (params[key] === undefined || params[key] === null || params[key] === '') return fallback;
  const n = Number(params[key]);
  return Number.isFinite(n) ? n : fallback;
}

function callTimeout(ops, extraMs = 0) {
  return Math.max(Number(ops.config.mcp.callTimeoutMs) || 150000, Number(extraMs) || 0);
}

function isNotFound(err) {
  return err instanceof RpcError && ['invalid_state', 'not_found'].includes(err.code);
}

function isIncomplete(err) {
  return err instanceof RpcError && ['action_incomplete', 'path_not_found'].includes(err.code);
}

const TWO = (v) => Math.round(Number(v) * 100) / 100;

// ------------------------------------------------------------------ goto/pearl

async function macroGoto(ops, rec, params, { signal }) {
  const x = needNumber(params, 'x');
  const y = needNumber(params, 'y');
  const z = needNumber(params, 'z');
  const timeoutMs = clamp(optNumber(params, 'timeoutMs', 60000), 1000, 900000);
  const pos = (rec.position || rec.stateData?.position || null);
  const start = pos && Number.isFinite(Number(pos.x)) && Number.isFinite(Number(pos.z))
    ? { x: Number(pos.x), y: Number(pos.y), z: Number(pos.z) }
    : null;
  const totalHorizontal = start ? Math.hypot(x - start.x, z - start.z) : 0;
  // "Walk next to this block" semantics: if the exact target has no path,
  // retry once with an A* offset so the bot stops at the nearest reachable
  // standable position. Pass near:false to require the exact coordinate.
  const nearFallback = params.near === false ? 0 : clamp(optNumber(params, 'radius', 2), 0, 6);
  // Never plan through unloaded chunks. Long moves are broken into short legs
  // so the server can stream terrain and MCC can re-plan as chunks arrive.
  const LEG = clamp(optNumber(params, 'leg', 24), 8, 64);
  const split = start && totalHorizontal > LEG + 0.5;
  let finalData = null;
  let legs = 0;

  const moveLeg = async (tx, ty, tz, legTimeoutMs, isFinal) => {
    let legMaxOffset = isFinal ? optNumber(params, 'maxOffset', 0) : Math.max(optNumber(params, 'maxOffset', 0), 2);
    let fallbackTried = false;
    let lastErr = null;
    for (let attempt = 0; attempt < 6; attempt += 1) {
      try {
        const res = await ops.callTool(
          rec,
          'mcc_move_to',
          {
            x: tx,
            y: ty,
            z: tz,
            allowUnsafe: !!params.allowUnsafe,
            timeoutMs: legTimeoutMs,
            ...(legMaxOffset > 0 ? { maxOffset: legMaxOffset } : {}),
            ...(isFinal && params.minOffset !== undefined ? { minOffset: optNumber(params, 'minOffset', 0) } : {}),
          },
          { signal, timeoutMs: callTimeout(ops, legTimeoutMs + 30000) }
        );
        return { ...(res?.data || {}), ...(fallbackTried ? { nearFallback: true } : {}) };
      } catch (err) {
        if (isCancelled(err)) throw err;
        lastErr = err;
        const text = String(err?.message || err);
        if (/chunk_not_loaded|chunk not loaded|ChunkNotLoad/i.test(text) && attempt < 5) {
          await sleep(900, signal);
          continue;
        }
        if (!fallbackTried && isFinal && nearFallback > 0 && legMaxOffset < nearFallback
            && (isIncomplete(err) || /path_not_found|action_incomplete|unreachable/i.test(text))) {
          legMaxOffset = nearFallback;
          fallbackTried = true;
          continue;
        }
        break;
      }
    }
    if (lastErr) {
      if (isIncomplete(lastErr) || lastErr instanceof RpcError) {
        throw fail(
          'goto_failed',
          `Could not reach (${TWO(tx)}, ${TWO(ty)}, ${TWO(tz)}) within ${Math.round(legTimeoutMs / 1000)}s: ${lastErr.message}`,
          'Move in shorter legs; use ai2b2t_macro goto for long distances (mcc_move_to refuses unloaded chunks); check that the target is reachable, or try allowUnsafe:true.'
        );
      }
      throw lastErr;
    }
    return {};
  };

  if (!split) {
    finalData = await moveLeg(x, y, z, timeoutMs, true);
    legs = 1;
  } else {
    let cur = { ...start };
    const perLeg = clamp(Math.min(timeoutMs, 45000), 5000, 45000);
    for (let guard = 0; guard < 200; guard += 1) {
      abortCheck(signal);
      const remaining = Math.hypot(x - cur.x, z - cur.z);
      if (remaining <= 0.5) break;
      const isFinalLeg = remaining <= LEG;
      const d = isFinalLeg ? remaining : LEG;
      const t = remaining > 0 ? d / remaining : 1;
      const tx = isFinalLeg ? x : cur.x + (x - cur.x) * t;
      const tz = isFinalLeg ? z : cur.z + (z - cur.z) * t;
      // Intermediate legs keep the current standing Y. Interpolating Y can put
      // the leg goal inside a wall/air above a ruin; keeping the current Y plus
      // a small maxOffset lets A* stop on the nearest valid surface.
      const ty = isFinalLeg ? y : cur.y;
      const data = await moveLeg(tx, ty, tz, perLeg, isFinalLeg);
      legs += 1;
      finalData = data;
      const fl = data.finalLocation || data.position || null;
      if (fl && Number.isFinite(Number(fl.x)) && Number.isFinite(Number(fl.z))) {
        cur = { x: Number(fl.x), y: Number(fl.y), z: Number(fl.z) };
      } else {
        const p = rec.position || rec.stateData?.position || null;
        if (p) cur = { x: Number(p.x), y: Number(p.y), z: Number(p.z) };
      }
      // If a leg made no meaningful progress, do not loop forever.
      if (Math.hypot(x - cur.x, z - cur.z) >= remaining - 0.25 && guard > 0) break;
    }
  }
  const d = finalData || {};
  return {
    arrived: d.arrived !== false,
    position: d.finalLocation || null,
    distanceMoved: d.distanceMoved ?? null,
    finalDistance: d.finalDistance ?? null,
    legs,
    ...(d.nearFallback ? { nearFallback: true, nearRadius: nearFallback } : {}),
  };
}

// ------------------------------------------------------------------ mine

const FOOD_PREFERENCE = [
  'cookedbeef',
  'cookedporkchop',
  'cookedchicken',
  'cookedmutton',
  'cookedrabbit',
  'cookedsalmon',
  'cookedcod',
  'bakedpotato',
  'bread',
  'carrot',
  'apple',
  'melonslice',
  'sweetberries',
  'glowberries',
  'pumpkinpie',
  'beetroot',
  'driedkelp',
  'honeybottle',
  'mushroomstew',
  'rabbitstew',
  'goldenapple',
  'potato',
];

function normalizeType(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/[\s_-]/g, '');
}

function isFoodType(type) {
  const t = normalizeType(type);
  if (!t) return false;
  if (/rotten|spider|poisonous|pufferfish|chorus|suspicious|enchanted/.test(t)) return false;
  return /cooked|bread|apple|porkchop|beef|chicken|mutton|salmon|cod|potato|carrot|melon|berries|pie|stew|kelp|honey|beetroot|mushroom|rabbit|cookie|glow/.test(
    t
  );
}

export function pickFoodItem(inventoryData) {
  const slots = Array.isArray(inventoryData?.slots) ? inventoryData.slots : [];
  const types = [];
  for (const s of slots) {
    if (!s || !s.type) continue;
    const t = String(s.type);
    if (!isFoodType(t)) continue;
    const slot = Number(s.slot);
    const idx = FOOD_PREFERENCE.indexOf(normalizeType(t));
    types.push({
      type: t,
      slot,
      count: Number(s.count) || 0,
      pref: idx === -1 ? 999 : idx,
      inHotbar: slot >= 36 && slot <= 44 ? 0 : 1,
    });
  }
  // Prefer hotbar food (select_item only works on hotbar items), then the
  // preference order.
  types.sort((a, b) => a.inHotbar - b.inHotbar || a.pref - b.pref || String(a.type).localeCompare(String(b.type)));
  return types[0] || null;
}

async function pickupNearbyDrops(ops, rec, params, block, { signal }) {
  const itemType = params.drop ? String(params.drop) : null;
  if (itemType) {
    try {
      await ops.callTool(
        rec,
        'mcc_items_pickup',
        { itemType, radius: 8, maxItems: 20, timeoutMs: 5000 },
        { signal, timeoutMs: callTimeout(ops, 20000) }
      );
    } catch (err) {
      if (isCancelled(err)) throw err;
      // Best effort: drops may be a different item type than requested.
    }
    return;
  }
  let list;
  try {
    list = await ops.callTool(rec, 'mcc_items_list', { radius: 8, maxCount: 20 }, { signal, timeoutMs: 10000 });
  } catch (err) {
    if (isCancelled(err)) throw err;
    return;
  }
  const items = Array.isArray(list?.data?.items) ? list.data.items : [];
  const types = [];
  for (const it of items) {
    if (!it || !it.itemType) continue;
    if (Number.isFinite(Number(it.distance)) && Number(it.distance) > 8) continue;
    if (!types.includes(it.itemType)) types.push(it.itemType);
  }
  for (const t of types.slice(0, 3)) {
    try {
      await ops.callTool(
        rec,
        'mcc_items_pickup',
        { itemType: t, radius: 8, maxItems: 20, timeoutMs: 5000 },
        { signal, timeoutMs: callTimeout(ops, 20000) }
      );
    } catch (err) {
      if (isCancelled(err)) throw err;
      // ignore individual pickup failures
    }
  }
}

async function macroMine(ops, rec, params, { signal, progress }) {
  const block = requireString(params, 'block');
  const count = clamp(Math.round(optNumber(params, 'count', 1)), 1, 1000);
  const radius = clamp(Math.round(optNumber(params, 'radius', 6)), 1, 32);
  const timeoutMs = clamp(optNumber(params, 'timeoutMs', 120000), 5000, 900000);
  const deadline = Date.now() + timeoutMs;
  let mined = 0;
  let timedOut = false;
  let note = null;
  let failures = 0;
  const tried = new Set();
  progress.mined = 0;
  progress.remaining = count;

  while (mined < count) {
    abortCheck(signal);
    if (Date.now() >= deadline) {
      timedOut = true;
      break;
    }
    let find;
    try {
      find = await ops.callTool(
        rec,
        'mcc_blocks_find',
        { query: block, radius, maxCount: 64, exactMatch: !!params.exactMatch },
        { signal, timeoutMs: 20000 }
      );
    } catch (err) {
      if (isCancelled(err)) throw err;
      throw fail('mine_failed', `Block search for "${block}" failed: ${err.message}`);
    }
    const blocks = (Array.isArray(find?.data?.blocks) ? find.data.blocks : []).filter(
      (b) => !tried.has(`${b.x},${b.y},${b.z}`)
    );
    if (!blocks.length) {
      note = `No more "${block}" blocks found within radius ${radius}.`;
      break;
    }
    blocks.sort((a, b) => (Number(a.distance) || 1e9) - (Number(b.distance) || 1e9));
    const target = blocks[0];
    const key = `${target.x},${target.y},${target.z}`;

    // Approach the block: first try standing at the block (pathfinder stops
    // within tolerance), then the air above it. Failure is non-fatal if the
    // block is already within reach.
    const approach = async (x, y, z, allowUnsafe, ms) => {
      try {
        await ops.callTool(
          rec,
          'mcc_move_to',
          { x, y, z, allowUnsafe, timeoutMs: Math.max(1500, Math.min(ms, deadline - Date.now())) },
          { signal, timeoutMs: callTimeout(ops, ms + 20000) }
        );
        return true;
      } catch (err) {
        if (isCancelled(err)) throw err;
        return false;
      }
    };
    if (!(await approach(target.x, target.y, target.z, false, 10000))) {
      await approach(target.x, target.y + 1, target.z, true, 8000);
    }
    abortCheck(signal);

    try {
      await ops.callTool(
        rec,
        'mcc_dig_block',
        { x: target.x, y: target.y, z: target.z, durationSeconds: 0 },
        { signal, timeoutMs: callTimeout(ops, 30000) }
      );
      mined += 1;
      failures = 0;
      progress.mined = mined;
      progress.remaining = Math.max(0, count - mined);
    } catch (err) {
      if (isCancelled(err)) throw err;
      tried.add(key);
      failures += 1;
      if (failures >= 3 && mined === 0) {
        throw fail(
          'mine_failed',
          `Could not dig "${block}" at (${target.x},${target.y},${target.z}): ${truncate(err.message || String(err), 200)}`,
          'Check reach, tool, and protection; use observe/raycast first.'
        );
      }
      continue;
    }
    await pickupNearbyDrops(ops, rec, params, block, { signal });
  }

  if (mined === 0) {
    throw fail(
      timedOut ? 'mine_timeout' : 'no_blocks_found',
      note || `Mined 0 "${block}" blocks within ${Math.round(timeoutMs / 1000)}s (radius ${radius}).`,
      'Move closer, increase radius/timeout, or verify the block name with blocks_find via action mcp.'
    );
  }
  return {
    mined,
    remaining: Math.max(0, count - mined),
    stopped: false,
    ...(timedOut ? { timedOut: true } : {}),
    ...(note ? { note } : {}),
  };
}

// ------------------------------------------------------------------ follow

async function macroFollow(ops, rec, params, { signal, progress }) {
  const player = requireString(params, 'player');
  const durationMs = clamp(optNumber(params, 'durationMs', 30000), 1000, 900000);
  const distance = clamp(optNumber(params, 'distance', 3), 1, 64);
  const deadline = Date.now() + durationMs;
  let locatedOnce = false;
  let finalDistance = null;
  let stops = 0;
  let note = null;

  while (Date.now() < deadline) {
    abortCheck(signal);
    let loc;
    try {
      loc = await ops.callTool(
        rec,
        'mcc_player_locate',
        { playerName: player, includeSelf: false },
        { signal, timeoutMs: 10000 }
      );
      locatedOnce = true;
      finalDistance = Number.isFinite(Number(loc?.data?.distance)) ? Number(loc.data.distance) : null;
      progress.distance = finalDistance;
      if (finalDistance !== null && finalDistance <= distance) {
        await sleep(300, signal);
        continue;
      }
    } catch (err) {
      if (isCancelled(err)) throw err;
      if (isNotFound(err)) {
        if (!locatedOnce) {
          throw fail(
            'player_not_found',
            `Player "${player}" is not tracked by MCC.`,
            'Move closer or check nearbyPlayers via observe.'
          );
        }
        note = 'player left tracking range';
        break;
      }
      throw err;
    }
    const moveTimeout = clamp(deadline - Date.now(), 1500, 6000);
    try {
      await ops.callTool(
        rec,
        'mcc_move_to_player',
        { playerName: player, allowUnsafe: !!params.allowUnsafe, timeoutMs: moveTimeout },
        { signal, timeoutMs: callTimeout(ops, moveTimeout + 20000) }
      );
      stops += 1;
    } catch (err) {
      if (isCancelled(err)) throw err;
      if (isNotFound(err)) {
        note = 'player left tracking range';
        break;
      }
      if (!isIncomplete(err)) throw err;
      // action_incomplete: the player kept moving; re-locate and follow again.
    }
    await sleep(250, signal);
  }
  return {
    followed: player,
    durationMs,
    finalDistance,
    stops,
    ...(note ? { note } : {}),
  };
}

// ------------------------------------------------------------------ combat

async function macroCombat(ops, rec, params, { signal, progress }) {
  const durationMs = clamp(optNumber(params, 'durationMs', 10000), 1000, 900000);
  const radius = clamp(optNumber(params, 'radius', 6), 1, 64);
  const intervalMs = clamp(optNumber(params, 'intervalMs', 600), 100, 5000);
  const deadline = Date.now() + durationMs;
  const fixedId =
    params.entityId !== undefined && params.entityId !== null && params.entityId !== ''
      ? Math.round(Number(params.entityId))
      : null;
  const autoTarget = fixedId === null || !!params.player || !!params.type || !!params.nearest;
  let targetInfo = null;
  let targetId = fixedId;
  let attacks = 0;
  let everFound = false;
  let lost = false;

  while (Date.now() < deadline) {
    abortCheck(signal);
    if (autoTarget) {
      try {
        const t = await resolveNearestEntity(
          ops,
          rec,
          {
            nearest: params.player ? 'player' : params.type ? 'entity' : params.nearest ?? true,
            type: params.type,
            name: params.player ?? params.name,
            radius,
          },
          { signal, timeoutMs: 10000 }
        );
        targetId = t.id;
        targetInfo = { id: t.id, type: t.type ?? null, name: t.name ?? null, distance: t.distance ?? null };
        everFound = true;
      } catch (err) {
        if (isCancelled(err)) throw err;
        if (err instanceof RpcError && err.code === 'entity_not_found') {
          if (!everFound) {
            throw fail(
              'target_not_found',
              `No target within ${radius} blocks${params.player ? ` for player "${params.player}"` : ''}${params.type ? ` of type "${params.type}"` : ''}.`,
              'Move closer or increase radius; check entities/nearbyPlayers with observe.'
            );
          }
          lost = true;
          break;
        }
        throw err;
      }
    }
    if (targetId === null || targetId === undefined) {
      if (!everFound) throw fail('target_not_found', 'No target entity to attack.');
      lost = true;
      break;
    }
    try {
      await ops.callTool(rec, 'mcc_entity_attack', { entityId: targetId }, { signal, timeoutMs: 10000 });
      attacks += 1;
      progress.attacks = attacks;
      everFound = true;
    } catch (err) {
      if (isCancelled(err)) throw err;
      if (!autoTarget) {
        lost = true;
        break;
      }
      targetId = null;
      // reacquire on the next iteration
    }
    await sleep(intervalMs, signal);
  }
  if (attacks === 0) {
    throw fail('combat_no_attack', 'No attack was performed (target lost or unreachable).', 'Use observe to check the target.');
  }
  return {
    attacks,
    target: targetInfo,
    durationMs,
    ...(lost ? { note: 'target lost before the duration ended' } : {}),
  };
}

// ------------------------------------------------------------------ eat

async function macroEat(ops, rec, params, { signal, progress }) {
  const untilFull = params.untilFull !== false;
  const maxUses = clamp(Math.round(optNumber(params, 'count', untilFull ? 4 : 1)), 1, 10);
  const useDelayMs = clamp(optNumber(params, 'useDelayMs', 1200), 300, 5000);
  let ate = 0;
  let lastItem = null;
  let snapshot = null;
  for (let i = 0; i < maxUses; i++) {
    abortCheck(signal);
    try {
      const res = await ops.callTool(rec, 'mcc_inventory_snapshot', { inventoryId: 0 }, { signal, timeoutMs: 10000 });
      snapshot = res?.data || {};
    } catch (err) {
      if (isCancelled(err)) throw err;
      if (i === 0) throw fail('eat_failed', `Could not read inventory: ${err.message}`);
      break;
    }
    const food = pickFoodItem(snapshot);
    if (!food) {
      if (i === 0) {
        throw fail(
          'no_food',
          'No known food item was found in the player inventory.',
          'MCC MCP does not expose the food/saturation level; inspect inventory first.'
        );
      }
      break;
    }
    lastItem = food.type;
    try {
      if (food.slot < HOTBAR_FIRST || food.slot > HOTBAR_LAST) {
        // Food is in the main inventory: best-effort move into the hotbar first.
        const moved = await moveSlotToHotbar(ops, rec, snapshot, food, null, { signal });
        if (!moved.ok) {
          if (i === 0 && ate === 0) {
            throw fail(
              'eat_failed',
              `Food "${food.type}" is not in the hotbar and could not be moved there: ${moved.error?.message || 'move failed'}`,
              'Move food into the hotbar manually (or via macro equip), then retry eat.'
            );
          }
          break;
        }
        await ops.callTool(rec, 'mcc_change_hotbar_slot', { slot: moved.slot }, { signal, timeoutMs: 10000 });
      } else {
        await ops.callTool(
          rec,
          'mcc_select_item',
          { itemType: food.type, preferLowestSlot: true },
          { signal, timeoutMs: 10000 }
        );
      }
      await ops.callTool(rec, 'mcc_use_item_on_hand', {}, { signal, timeoutMs: 10000 });
      ate += 1;
      progress.ate = ate;
    } catch (err) {
      if (isCancelled(err)) throw err;
      if (i === 0 && ate === 0) {
        if (err instanceof RpcError) throw err;
        throw fail('eat_failed', `Could not eat ${food.type}: ${truncate(err.message || String(err), 200)}`);
      }
      break;
    }
    await sleep(useDelayMs, signal);
  }
  return {
    ate,
    item: lastItem,
    untilFull,
    note:
      'MCC MCP does not expose the food/saturation level; "untilFull" eats up to 4 items (or count) rather than checking fullness.',
  };
}

// ------------------------------------------------------------------ inventory moves

function findItemSlots(inventoryData, query) {
  const q = normalizeType(query);
  const slots = Array.isArray(inventoryData?.slots) ? inventoryData.slots : [];
  const exact = [];
  const partial = [];
  for (const s of slots) {
    if (!s || !s.type) continue;
    const n = normalizeType(s.type);
    if (!n) continue;
    if (n === q) exact.push({ slot: Number(s.slot), type: String(s.type), count: Number(s.count) || 0 });
    else if (n.includes(q) || q.includes(n)) partial.push({ slot: Number(s.slot), type: String(s.type), count: Number(s.count) || 0 });
  }
  return [...exact, ...partial].sort((a, b) => a.slot - b.slot);
}

const HOTBAR_FIRST = 36;
const HOTBAR_LAST = 44;

async function snapshotPlayer(ops, rec, { signal }) {
  const res = await ops.callTool(rec, 'mcc_inventory_snapshot', { inventoryId: 0 }, { signal, timeoutMs: 12000 });
  return res?.data || {};
}

/**
 * Best-effort move of an inventory item into a hotbar slot using generic
 * window clicks. MCC MCP has no dedicated move/hotbar/offhand swap tool.
 * Returns {ok:true, slot, type} or {ok:false, error:{code,message}, note}.
 */
async function moveSlotToHotbar(ops, rec, snap, pick, slotParam, { signal }) {
  const occupied = new Set(
    (snap.slots || [])
      .filter((s) => s && s.type && !/^air$/i.test(String(s.type)))
      .map((s) => Number(s.slot))
  );
  let targetHotbar = slotParam;
  if (targetHotbar === null) {
    for (let s = HOTBAR_FIRST; s <= HOTBAR_LAST; s++) {
      if (!occupied.has(s)) {
        targetHotbar = s - HOTBAR_FIRST + 1;
        break;
      }
    }
  }
  if (targetHotbar === null) {
    return {
      ok: false,
      error: {
        code: 'hotbar_full',
        message: `No empty hotbar slot for "${pick.type}". Pass slot (1-9) to swap with a specific slot.`,
      },
      note: 'MCC has no direct move-to-slot tool; the runner performs best-effort window clicks.',
    };
  }
  const targetSlot = HOTBAR_FIRST + (targetHotbar - 1);
  const click = async (slot, actionType = 'LeftClick') => {
    await ops.callTool(
      rec,
      'mcc_inventory_window_action',
      { inventoryId: 0, slotId: slot, actionType },
      { signal, timeoutMs: 10000 }
    );
  };
  try {
    const targetOccupied = occupied.has(targetSlot);
    await click(pick.slot, 'LeftClick');
    await click(targetSlot, 'LeftClick');
    if (targetOccupied) await click(pick.slot, 'LeftClick');
    await sleep(350, signal);
    const after = await snapshotPlayer(ops, rec, { signal });
    const nowAtTarget = (after.slots || []).find((s) => Number(s.slot) === targetSlot);
    if (!nowAtTarget || !nowAtTarget.type || normalizeType(nowAtTarget.type) !== normalizeType(pick.type)) {
      return {
        ok: false,
        error: {
          code: 'equip_failed',
          message: `Window clicks did not move "${pick.type}" into hotbar slot ${targetHotbar}.`,
        },
        note: 'MCC MCP only exposes generic window clicks (no dedicated move/hotbar/offhand swap tool); move the item manually with action "container" op "click", or use select on an item already in the hotbar.',
      };
    }
    return { ok: true, slot: targetHotbar, type: nowAtTarget.type };
  } catch (err) {
    if (isCancelled(err)) throw err;
    return {
      ok: false,
      error: { code: 'equip_failed', message: `Best-effort window clicks failed: ${truncate(err.message || String(err), 200)}` },
      note: 'MCC MCP only exposes generic window clicks; move the item manually if this keeps failing.',
    };
  }
}

async function macroEquip(ops, rec, params, { signal }) {
  const item = requireString(params, 'item');
  let slotParam = null;
  if (params.slot !== undefined && params.slot !== null && params.slot !== '') {
    slotParam = Math.round(Number(params.slot));
    if (!Number.isInteger(slotParam) || slotParam < 1 || slotParam > 9) throw fail('bad_request', 'slot must be 1-9.');
  }
  const snap = await snapshotPlayer(ops, rec, { signal });
  const matches = findItemSlots(snap, item);
  if (!matches.length) throw fail('item_not_found', `Item "${item}" was not found in the player inventory.`);

  const pick = matches[0];
  if (pick.slot >= HOTBAR_FIRST && pick.slot <= HOTBAR_LAST) {
    // Already in the hotbar: select it (MCC's select_item does not rearrange).
    try {
      await ops.callTool(rec, 'mcc_select_item', { itemType: pick.type, preferLowestSlot: true }, { signal, timeoutMs: 10000 });
    } catch (err) {
      if (isCancelled(err)) throw err;
      throw fail('equip_failed', `Could not select ${pick.type}: ${truncate(err.message || String(err), 160)}`);
    }
    return { equipped: true, item: pick.type, slot: pick.slot - HOTBAR_FIRST + 1, alreadyInHotbar: true };
  }

  const moved = await moveSlotToHotbar(ops, rec, snap, pick, slotParam, { signal });
  if (!moved.ok) return moved;
  try {
    await ops.callTool(rec, 'mcc_change_hotbar_slot', { slot: moved.slot }, { signal, timeoutMs: 10000 });
  } catch (err) {
    if (isCancelled(err)) throw err;
    throw fail('equip_failed', `Moved ${moved.type} to hotbar slot ${moved.slot}, but could not select it: ${truncate(err.message || String(err), 160)}`);
  }
  return { equipped: true, item: moved.type, slot: moved.slot, moved: true };
}

async function macroOffhand(ops, rec, params, { signal }) {
  const item = requireString(params, 'item');
  const snap = await snapshotPlayer(ops, rec, { signal });
  const off = (snap.slots || []).find((s) => Number(s.slot) === 45);
  const q = normalizeType(item);
  if (off && off.type && normalizeType(off.type).includes(q)) {
    return { ok: true, item: off.type, offhand: true, alreadyInOffhand: true };
  }
  return {
    ok: false,
    error: {
      code: 'unsupported',
      message: `MCC MCP has no offhand-swap action, so "${item}" cannot be moved to the offhand automatically.`,
    },
    note: 'Put the item in the offhand manually. auto_totem works around this by keeping a totem in the main hand instead.',
  };
}

// ------------------------------------------------------------------ auto_totem

function hasTotem(snap) {
  const slots = Array.isArray(snap?.slots) ? snap.slots : [];
  const off = slots.find((s) => Number(s.slot) === 45);
  const hotbar = slots.filter((s) => Number(s.slot) >= HOTBAR_FIRST && Number(s.slot) <= HOTBAR_LAST);
  const offhand = !!off && /totem/i.test(String(off.type || ''));
  const hotbarTotem = hotbar.some((s) => /totem/i.test(String(s.type || '')));
  const anyTotem = slots.some((s) => /totem/i.test(String(s.type || '')));
  return { offhand, hotbar: hotbarTotem, any: anyTotem };
}

async function swapHotbarItemToOffhand(ops, rec, hotbarSlot, { signal }) {
  let currentSlot = 1;
  try {
    const ps = await ops.callTool(rec, 'mcc_player_state', {}, { signal, timeoutMs: 6000 });
    const cs = Number(ps?.data?.currentSlot);
    if (Number.isFinite(cs) && cs >= 1 && cs <= 9) currentSlot = cs;
  } catch { /* default */ }
  await ops.callTool(rec, 'mcc_change_hotbar_slot', { slot: hotbarSlot }, { signal, timeoutMs: 6000 });
  await ops.callTool(rec, 'mcc_swap_offhand', {}, { signal, timeoutMs: 6000 });
  await sleep(250, signal);
  if (currentSlot !== hotbarSlot) {
    try { await ops.callTool(rec, 'mcc_change_hotbar_slot', { slot: currentSlot }, { signal, timeoutMs: 6000 }); } catch { /* ignore */ }
  }
}

async function macroAutoTotem(ops, rec, params, { signal, progress }) {
  if (params.enabled === false) return { enabled: false, note: 'auto_totem already inactive; loop stops via stop/macro stop.' };
  const threshold = clamp(optNumber(params, 'healthThreshold', 10), 1, 20);
  const intervalMs = clamp(optNumber(params, 'intervalMs', 500), 200, 5000);
  const durationMs = clamp(optNumber(params, 'durationMs', 0), 0, 900000);
  const deadline = durationMs > 0 ? Date.now() + durationMs : 0;
  let snap;
  try {
    snap = await snapshotPlayer(ops, rec, { signal });
  } catch (err) {
    if (isCancelled(err)) throw err;
    throw fail('mcp_unavailable', `auto_totem could not read inventory: ${err.message}`);
  }
  let totemState = hasTotem(snap);
  if (!totemState.any) {
    throw fail(
      'no_totem',
      'No TotemOfUndying found in the player inventory.',
      'MCC MCP cannot move items to the offhand; obtain a totem or place it in the hotbar first.'
    );
  }
  let holding = totemState.offhand;
  if (!holding && totemState.hotbar) {
    try {
      const hot = (Array.isArray(snap.slots) ? snap.slots : []).find(
        (s) => s && Number(s.slot) >= 36 && Number(s.slot) <= 44 && /totem/i.test(String(s.type || ''))
      );
      if (hot) {
        await swapHotbarItemToOffhand(ops, rec, Number(hot.slot) - 35, { signal });
        holding = true;
      }
    } catch (err) {
      if (isCancelled(err)) throw err;
    }
  }
  let lastSnapAt = Date.now();
  let health = null;
  let lowHealthSeen = false;
  progress.holdingTotem = holding;
  while (!deadline || Date.now() < deadline) {
    abortCheck(signal);
    try {
      const res = await ops.callTool(rec, 'mcc_player_state', {}, { signal, timeoutMs: 8000 });
      const h = Number(res?.data?.health);
      if (Number.isFinite(h)) {
        health = h;
        progress.health = h;
        if (h <= threshold) lowHealthSeen = true;
      }
    } catch (err) {
      if (isCancelled(err)) throw err;
    }
    if (Date.now() - lastSnapAt >= 1500) {
      lastSnapAt = Date.now();
      try {
        const s = await snapshotPlayer(ops, rec, { signal });
        totemState = hasTotem(s);
        if (!totemState.any) {
          return {
            ok: false,
            enabled: true,
            holdingTotem: false,
            lowHealthSeen,
            error: { code: 'no_totem', message: 'No TotemOfUndying remains in the inventory; auto_totem loop ended.' },
            note: 'Totem was consumed or dropped.',
          };
        }
        if (!holding && (totemState.hotbar || totemState.offhand)) {
          if (totemState.offhand) {
            holding = true;
            progress.holdingTotem = true;
          } else if (totemState.hotbar) {
            try {
              const hot = (Array.isArray(s.slots) ? s.slots : []).find(
                (x) => x && Number(x.slot) >= 36 && Number(x.slot) <= 44 && /totem/i.test(String(x.type || ''))
              );
              if (hot) {
                await swapHotbarItemToOffhand(ops, rec, Number(hot.slot) - 35, { signal });
                holding = true;
                progress.holdingTotem = true;
              }
            } catch (err) {
              if (isCancelled(err)) throw err;
            }
          }
        }
      } catch (err) {
        if (isCancelled(err)) throw err;
      }
    }
    await sleep(intervalMs, signal);
  }
  return {
    enabled: true,
    holdingTotem: holding,
    offhandTotem: totemState.offhand,
    health,
    healthThreshold: threshold,
    lowHealthSeen,
    note:
      'The totem is kept in the offhand via mcc_swap_offhand (vanilla F key), leaving the main hand free. The background auto_totem policy also does this; the loop ends on durationMs or stop/macro stop.',
  };
}

// ------------------------------------------------------------------ pearl

async function macroPearl(ops, rec, params, { signal }) {
  const x = needNumber(params, 'x');
  const y = needNumber(params, 'y');
  const z = needNumber(params, 'z');
  try {
    await ops.callTool(rec, 'mcc_select_item', { itemType: 'EnderPearl', preferLowestSlot: true }, { signal, timeoutMs: 10000 });
  } catch (err) {
    if (isCancelled(err)) throw err;
    if (err instanceof RpcError && ['invalid_state', 'item_not_found'].includes(err.code)) {
      throw fail('no_pearl', 'No EnderPearl found in the hotbar/inventory.');
    }
    throw err;
  }
  await ops.callTool(rec, 'mcc_look_at', { x, y, z }, { signal, timeoutMs: 10000 });
  await sleep(250, signal);
  await ops.callTool(rec, 'mcc_use_item_on_hand', {}, { signal, timeoutMs: 10000 });
  await sleep(600, signal);
  return { thrown: true, target: { x, y, z } };
}

// ------------------------------------------------------------------ pearl point lever

async function macroPearlGo(ops, rec, params, { signal }) {
  const policy = ops.manager.policy;
  let x = optNumber(params, 'x', null);
  let y = optNumber(params, 'y', null);
  let z = optNumber(params, 'z', null);
  let pointName = String(params.name || '').trim();
  if ((x === null || y === null || z === null) && policy) {
    const points = policy.points();
    const p = points.find((q) => q.name === pointName) || (pointName ? null : points[0]);
    if (!p) throw fail('pearl_not_found', `No pearl point named "${pointName || '(any)'}" in cloud memory.`, 'Add it under memory.pearlPoints first.');
    x = p.x; y = p.y; z = p.z; pointName = pointName || p.name;
  }
  if (x === null || y === null || z === null) throw fail('bad_request', 'pearl_go needs x,y,z or a known point name.');

  let pos = rec.position || rec.stateData?.position || null;
  let bx = Number(pos?.x); let by = Number(pos?.y); let bz = Number(pos?.z);
  if (!Number.isFinite(bx) || !Number.isFinite(bz)) {
    const st = await ops.callTool(rec, 'mcc_player_state', {}, { signal, timeoutMs: 8000 });
    const loc = st?.data?.location || st?.data?.position || {};
    bx = Number(loc.x); by = Number(loc.y); bz = Number(loc.z);
  }
  const dist = Math.hypot(x - bx, z - bz);
  if (!Number.isFinite(dist) || dist > 100) {
    throw fail('pearl_too_far', `Pearl point ${pointName || ''} is ${Number.isFinite(dist) ? Math.round(dist) : 'unknown'} blocks away (limit 100).`, 'Move closer before pulling the lever.');
  }

  // Path to the lever area. MCC's pathfinder never breaks blocks; this is
  // intentionally the only movement primitive used here.
  if (dist > 4.5) {
    const candidates = [
      [x + 0.5, y, z + 0.5],
      [x + 1.5, y, z + 0.5],
      [x - 0.5, y, z + 0.5],
      [x + 0.5, y, z + 1.5],
      [x + 0.5, y, z - 0.5],
    ];
    let ok = false;
    let lastErr = null;
    for (const [tx, ty, tz] of candidates) {
      try {
        await ops.callTool(rec, 'mcc_move_to', { x: tx, y: ty, z: tz, allowUnsafe: false, timeoutMs: 60000 }, { signal, timeoutMs: callTimeout(ops, 90000) });
        ok = true;
        break;
      } catch (err) {
        if (isCancelled(err)) throw err;
        lastErr = err;
      }
    }
    if (!ok) {
      throw fail('pearl_path_failed', `Could not walk to the lever for ${pointName || 'pearl point'}: ${truncate(lastErr?.message || String(lastErr), 200)}`, 'The path may be blocked; do not break base blocks. Move closer manually.');
    }
  }

  // Use a safe hand: an empty hotbar slot, or a tool, never a block/item that
  // could be placed against the lever.
  const snap = await snapshotPlayer(ops, rec, { signal });
  const slots = Array.isArray(snap.slots) ? snap.slots : [];
  const occupied = new Map();
  for (const s of slots) if (s && s.type && !/^air$/i.test(String(s.type))) occupied.set(Number(s.slot), s);
  let handSlot = null;
  for (let slot = HOTBAR_FIRST; slot <= HOTBAR_LAST; slot++) {
    if (!occupied.has(slot)) { handSlot = slot; break; }
  }
  if (handSlot === null) {
    for (let slot = HOTBAR_FIRST; slot <= HOTBAR_LAST; slot++) {
      const s = occupied.get(slot);
      if (s && /pickaxe|axe|shovel|sword|hoe|shears|bow|crossbow|trident|flint_and_steel/i.test(String(s.type))) {
        handSlot = slot; break;
      }
    }
  }
  if (handSlot === null) {
    throw fail('pearl_no_safe_hand', 'No empty hotbar slot or safe tool is available to right-click the lever without risking block placement.', 'Free a hotbar slot or put a tool in the hotbar; do not break base blocks.');
  }
  try {
    const wb = await ops.callTool(rec, 'mcc_world_block_at', { x, y, z }, { signal, timeoutMs: 8000 });
    const material = String(wb?.data?.material || '');
    if (!/lever|trapdoor|door|button/i.test(material)) {
      throw fail('pearl_not_lever', `Block at (${x},${y},${z}) is "${material || 'unknown'}", not a lever/trapdoor/button.`, 'Check the pearl point coordinates in memory.pearlPoints; do not use random blocks.');
    }
    await ops.callTool(rec, 'mcc_change_hotbar_slot', { slot: handSlot - HOTBAR_FIRST + 1 }, { signal, timeoutMs: 8000 });
    for (let i = 0; i < 2; i++) {
      await ops.callTool(rec, 'mcc_use_item_on_block', { x, y, z }, { signal, timeoutMs: 10000 });
      if (i === 0) await sleep(2500, signal);
    }
  } catch (err) {
    if (isCancelled(err)) throw err;
    throw fail('pearl_use_failed', `Could not right-click the lever: ${truncate(err?.message || String(err), 200)}`, 'Do not break blocks; check that the lever coordinates are correct.');
  }
  const sender = String(params.sender || '').trim();
  if (sender) {
    try {
      const text = `/tell ${sender} 已拉${pointName || '珍珠点'}拉杆`;
      await ops.manager.acquireChatSlot(rec, text);
      await ops.callTool(rec, 'mcc_send_chat', { text }, { signal, timeoutMs: 10000 });
    } catch { /* reply failure is non-fatal */ }
  }
  return { pulled: true, point: pointName || null, lever: { x, y, z } };
}

// ------------------------------------------------------------------ dispatch

export async function executeMacro(ops, rec, name, params = {}, { signal, progress = {} } = {}) {
  if (String(name).startsWith('storage_')) {
    const res = await executeStorageMacro(ops, rec, name, params, { signal, progress });
    if (res !== null) return res;
  }
  switch (name) {
    case 'goto':
      return macroGoto(ops, rec, params, { signal, progress });
    case 'travel':
      return macroGoto(ops, rec, params, { signal, progress });
    case 'mine':
      return macroMine(ops, rec, params, { signal, progress });
    case 'follow':
      return macroFollow(ops, rec, params, { signal, progress });
    case 'combat':
      return macroCombat(ops, rec, params, { signal, progress });
    case 'eat':
      return macroEat(ops, rec, params, { signal, progress });
    case 'equip':
      return macroEquip(ops, rec, params, { signal, progress });
    case 'offhand':
      return macroOffhand(ops, rec, params, { signal, progress });
    case 'auto_totem':
      return macroAutoTotem(ops, rec, params, { signal, progress });
    case 'pearl':
      return macroPearl(ops, rec, params, { signal, progress });
    case 'pearl_go':
      return macroPearlGo(ops, rec, params, { signal, progress });
    case 'stop':
      return { stopped: true };
    default:
      throw fail(
        'unknown_macro',
        `Unknown macro "${name}".`,
        'Known macros: goto, travel, mine, follow, combat, eat, equip, offhand, auto_totem, pearl, pearl_go, storage_scan, storage_put, storage_take, storage_rebalance, stop.'
      );
  }
}
