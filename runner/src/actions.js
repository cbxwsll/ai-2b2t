// Agent action mapping -> MCC MCP tools.
import { RpcError, fail, isCancelled } from './errors.js';
import { sleep, truncate, clamp } from './util.js';
import { compactInventory, compactInventorySearch } from './observe.js';

export const SAFE_ACTIONS = new Set([
  'chat',
  'command',
  'wait',
  'list_tools',
  'inventory',
  'raycast',
  'disconnect',
  'quit',
  'stop_macro',
  'stop',
]);

export function isSafeAction(name) {
  return SAFE_ACTIONS.has(name);
}

export const ACTION_NAMES = [
  'chat',
  'command',
  'move',
  'move_player',
  'look_at',
  'look_angles',
  'dig',
  'place',
  'use',
  'use_on',
  'select',
  'attack',
  'interact',
  'inventory',
  'container',
  'drop',
  'pickup',
  'respawn',
  'disconnect',
  'quit',
  'sneak',
  'sprint',
  'hotbar',
  'raycast',
  'animation',
  'run_internal',
  'mcp',
  'wait',
  'list_tools',
  'stop_macro',
  'stop',
];

export const MACRO_NAMES = ['goto', 'travel', 'mine', 'follow', 'combat', 'eat', 'equip', 'offhand', 'auto_totem', 'pearl', 'pearl_go', 'storage_scan', 'storage_put', 'storage_take', 'storage_rebalance', 'stop'];

const MAX_CHAT_LENGTH = 256;

function needNumber(params, key) {
  const n = Number(params[key]);
  if (params[key] === undefined || params[key] === null || params[key] === '' || !Number.isFinite(n)) {
    throw fail('bad_request', `Parameter "${key}" must be a number.`);
  }
  return n;
}

function optNumber(params, key, fallback) {
  if (params[key] === undefined || params[key] === null || params[key] === '') return fallback;
  const n = Number(params[key]);
  return Number.isFinite(n) ? n : fallback;
}

function optString(params, key, fallback) {
  if (params[key] === undefined || params[key] === null || params[key] === '') return fallback;
  return String(params[key]);
}

function requireString(params, key) {
  const v = params[key];
  if (v === undefined || v === null || String(v).trim() === '') {
    throw fail('bad_request', `Parameter "${key}" is required.`);
  }
  return String(v).trim();
}

/** Shrink oversized pass-through payloads so one MCP call cannot blow up the relay. */
export function shrinkData(value, { maxArray = 40, maxString = 1200, depth = 0, maxDepth = 6 } = {}) {
  if (value === null || value === undefined) return value ?? null;
  if (typeof value === 'string') return value.length > maxString ? `${value.slice(0, maxString - 1)}…` : value;
  if (typeof value !== 'object') return value;
  if (depth >= maxDepth) return Array.isArray(value) ? `[array ${value.length}]` : '[object]';
  if (Array.isArray(value)) {
    const out = value.slice(0, maxArray).map((v) => shrinkData(v, { maxArray, maxString, depth: depth + 1, maxDepth }));
    if (value.length > maxArray) out.push({ _truncated: value.length - maxArray });
    return out;
  }
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    out[k] = shrinkData(v, { maxArray, maxString, depth: depth + 1, maxDepth });
  }
  return out;
}

function toolTimeout(ops, extraMs = 0) {
  const base = Number(ops.config.mcp.callTimeoutMs) || 150000;
  return Math.max(base, Number(extraMs) || 0);
}

function pickDefined(obj) {
  const out = {};
  for (const [k, v] of Object.entries(obj)) if (v !== undefined && v !== null) out[k] = v;
  return out;
}

async function doChat(ops, rec, message, { signal, command = false, allowPublic = false } = {}) {
  let text = String(message ?? '')
    .replace(/[\r\n]+/g, ' ')
    .trim();
  if (!text) throw fail('bad_request', 'message is empty');
  if (command && !text.startsWith('/')) text = `/${text}`;
  const policy = ops.manager.policy;
  if (policy) {
    if (!command) policy.assertChat(rec, text, { allowPublic });
    else if (/^\/(tell|msg|w|s|whisper|t)\s/i.test(text)) policy.assertChat(rec, text, { allowPublic: true });
  }
  if (text.length > MAX_CHAT_LENGTH) {
    throw fail('bad_request', `Message is too long (${text.length} > ${MAX_CHAT_LENGTH} characters).`);
  }
  const slot = await ops.manager.acquireChatSlot(rec, text, { signal });
  if (slot.status === 'duplicate') {
    throw fail(
      'duplicate_message',
      `Refusing to send an identical message again within ${Math.round(slot.windowMs / 1000)}s: "${truncate(text, 80)}".`,
      '2b2t.xin rate-limits repeated messages and can flag bots; vary the text or wait.'
    );
  }
  let res;
  try {
    res = await ops.callTool(rec, 'mcc_send_chat', { text }, { signal, timeoutMs: 15000 });
  } catch (err) {
    // Allow an immediate retry if the send itself failed.
    rec.lastChatAt = 0;
    throw err;
  }
  const out = { ok: true, result: { sent: true, text, ...(res && res.message ? { message: res.message } : {}) } };
  if (rec.warnings && rec.warnings.length) {
    out.note = `Server rate-limit warning seen recently: ${rec.warnings[rec.warnings.length - 1]}`;
  }
  return out;
}

export async function resolveNearestEntity(ops, rec, params, opts) {
  const nearest = params.nearest;
  const typeFilter = optString(params, 'type', nearest === 'player' ? 'Player' : undefined);
  const nameFilter = optString(params, 'name', undefined);
  const radius = optNumber(params, 'radius', 16);
  const includePlayers = nearest === 'entity' ? false : true;
  let res;
  try {
    res = await ops.callTool(
      rec,
      'mcc_entity_nearest',
      pickDefined({ typeFilter, nameFilter, radius, includePlayers }),
      opts
    );
  } catch (err) {
    if (err instanceof RpcError && ['invalid_state', 'not_found'].includes(err.code)) {
      throw fail(
        'entity_not_found',
        `No matching entity within ${radius} blocks${nameFilter ? ` (name "${nameFilter}")` : ''}${typeFilter ? ` (type "${typeFilter}")` : ''}.`,
        'Move closer or broaden type/name/radius; observe nearbyPlayers/entities first.'
      );
    }
    throw err;
  }
  const target = res?.data;
  if (!target || target.id === undefined || target.id === null) {
    throw fail('entity_not_found', 'MCC did not return a target entity.', 'Move closer and retry.');
  }
  return target;
}

/**
 * Execute one agent action. Gating is done by RunnerOps before this is called.
 */
export async function executeAction(ops, rec, name, params = {}, opts = {}) {
  const signal = opts.signal;
  const manager = ops.manager;
  const action = String(name || '').trim();

  switch (action) {
    case 'wait': {
      const ms = clamp(optNumber(params, 'ms', 0), 0, 300000);
      await sleep(ms, signal);
      return { ok: true, result: { waitedMs: ms } };
    }

    case 'list_tools': {
      const raw = await manager.listTools(rec, { signal });
      const list = Array.isArray(raw) ? raw : Array.isArray(raw?.tools) ? raw.tools : [];
      const tools = list.map((t) => ({
        name: t.name,
        description: truncate(String(t.description || '').split('\n')[0], 140),
        params: Object.keys(t.inputSchema?.properties || {}),
      }));
      tools.sort((a, b) => String(a.name).localeCompare(String(b.name)));
      return { ok: true, result: { count: tools.length, tools } };
    }

    case 'chat': {
      return doChat(ops, rec, requireString(params, 'message'), { signal, command: false, allowPublic: params.allowPublic === true });
    }

    case 'command': {
      return doChat(ops, rec, requireString(params, 'command'), { signal, command: true, allowPublic: params.allowPublic === true });
    }

    case 'move': {
      const x = needNumber(params, 'x');
      const y = needNumber(params, 'y');
      const z = needNumber(params, 'z');
      const timeoutMs = clamp(optNumber(params, 'timeoutMs', 60000), 1000, 600000);
      const res = await ops.callTool(
        rec,
        'mcc_move_to',
        pickDefined({
          x,
          y,
          z,
          allowUnsafe: !!params.allowUnsafe,
          allowDirectTeleport: !!params.allowDirectTeleport,
          maxOffset: optNumber(params, 'maxOffset', undefined),
          minOffset: optNumber(params, 'minOffset', undefined),
          timeoutMs,
        }),
        { signal, timeoutMs: toolTimeout(ops, timeoutMs + 30000) }
      );
      const d = res?.data || {};
      return {
        ok: true,
        result: {
          arrived: d.arrived !== false,
          position: d.finalLocation || null,
          distanceMoved: d.distanceMoved ?? null,
          finalDistance: d.finalDistance ?? null,
        },
      };
    }

    case 'move_player': {
      const player = requireString(params, 'player');
      const timeoutMs = clamp(optNumber(params, 'timeoutMs', 60000), 1000, 600000);
      const res = await ops.callTool(
        rec,
        'mcc_move_to_player',
        pickDefined({
          playerName: player,
          allowUnsafe: !!params.allowUnsafe,
          allowDirectTeleport: !!params.allowDirectTeleport,
          maxOffset: optNumber(params, 'maxOffset', undefined),
          minOffset: optNumber(params, 'minOffset', undefined),
          timeoutMs,
        }),
        { signal, timeoutMs: toolTimeout(ops, timeoutMs + 30000) }
      );
      const d = res?.data || {};
      return {
        ok: true,
        result: {
          arrived: d.arrived !== false,
          player,
          finalLocation: d.finalLocation || null,
          finalDistance: d.finalDistance ?? null,
        },
      };
    }

    case 'look_at': {
      const res = await ops.callTool(
        rec,
        'mcc_look_at',
        { x: needNumber(params, 'x'), y: needNumber(params, 'y'), z: needNumber(params, 'z') },
        { signal, timeoutMs: 15000 }
      );
      return { ok: true, result: shrinkData(res?.data, { maxArray: 10 }) };
    }

    case 'look_angles': {
      const res = await ops.callTool(
        rec,
        'mcc_look_angles',
        { yaw: needNumber(params, 'yaw'), pitch: needNumber(params, 'pitch') },
        { signal, timeoutMs: 15000 }
      );
      return { ok: true, result: shrinkData(res?.data, { maxArray: 10 }) };
    }

    case 'dig': {
      ops.manager.policy?.assertDig(rec, params);
      const durationSeconds = clamp(optNumber(params, 'durationSeconds', 0), 0, 600);
      const res = await ops.callTool(
        rec,
        'mcc_dig_block',
        { x: needNumber(params, 'x'), y: needNumber(params, 'y'), z: needNumber(params, 'z'), durationSeconds },
        { signal, timeoutMs: toolTimeout(ops, durationSeconds * 1000 + 30000) }
      );
      return { ok: true, result: shrinkData(res?.data, { maxArray: 10 }) };
    }

    case 'place': {
      ops.manager.policy?.assertPlace(rec, params);
      const res = await ops.callTool(
        rec,
        'mcc_place_block',
        pickDefined({
          x: Math.round(needNumber(params, 'x')),
          y: Math.round(needNumber(params, 'y')),
          z: Math.round(needNumber(params, 'z')),
          face: optString(params, 'face', 'Up'),
          hand: optString(params, 'hand', 'MainHand'),
          lookAtBlock: !!params.lookAtBlock,
        }),
        { signal, timeoutMs: 20000 }
      );
      return { ok: true, result: shrinkData(res?.data, { maxArray: 10 }) };
    }

    case 'use': {
      const res = await ops.callTool(rec, 'mcc_use_item_on_hand', {}, { signal, timeoutMs: 20000 });
      return { ok: true, result: shrinkData(res?.data, { maxArray: 10 }) };
    }

    case 'use_on': {
      const res = await ops.callTool(
        rec,
        'mcc_use_item_on_block',
        { x: needNumber(params, 'x'), y: needNumber(params, 'y'), z: needNumber(params, 'z') },
        { signal, timeoutMs: 20000 }
      );
      return { ok: true, result: shrinkData(res?.data, { maxArray: 10 }) };
    }

    case 'select': {
      if (params.slot !== undefined && params.slot !== null && params.slot !== '') {
        const slot = Math.round(Number(params.slot));
        if (!Number.isInteger(slot) || slot < 1 || slot > 9) throw fail('bad_request', 'slot must be 1-9.');
        const res = await ops.callTool(rec, 'mcc_change_hotbar_slot', { slot }, { signal, timeoutMs: 15000 });
        return { ok: true, result: shrinkData(res?.data, { maxArray: 10 }) };
      }
      const item = requireString(params, 'item');
      const res = await ops.callTool(
        rec,
        'mcc_select_item',
        { itemType: item, preferLowestSlot: params.preferLowestSlot !== false },
        { signal, timeoutMs: 15000 }
      );
      return { ok: true, result: shrinkData(res?.data, { maxArray: 10 }) };
    }

    case 'attack': {
      if (params.entityId !== undefined && params.entityId !== null && params.entityId !== '') {
        const entityId = Math.round(Number(params.entityId));
        const res = await ops.callTool(rec, 'mcc_entity_attack', { entityId }, { signal, timeoutMs: 20000 });
        return { ok: true, result: shrinkData(res?.data, { maxArray: 10 }) };
      }
      if (!params.nearest && !params.type && !params.name) {
        throw fail('bad_request', 'attack needs entityId, or nearest/type/name.');
      }
      const target = await resolveNearestEntity(ops, rec, params, { signal, timeoutMs: 20000 });
      const res = await ops.callTool(rec, 'mcc_entity_attack', { entityId: target.id }, { signal, timeoutMs: 20000 });
      return {
        ok: true,
        result: {
          target: { id: target.id, type: target.type ?? null, name: target.name ?? null, distance: target.distance ?? null },
          ...(res?.data && typeof res.data === 'object' ? shrinkData(res.data, { maxArray: 10 }) : {}),
        },
      };
    }

    case 'interact': {
      const entityId = Math.round(needNumber(params, 'entityId'));
      const res = await ops.callTool(
        rec,
        'mcc_entity_interact',
        pickDefined({
          entityId,
          interaction: optString(params, 'interaction', 'Interact'),
          hand: optString(params, 'hand', 'MainHand'),
        }),
        { signal, timeoutMs: 20000 }
      );
      return { ok: true, result: shrinkData(res?.data, { maxArray: 10 }) };
    }

    case 'inventory': {
      if (params.search !== undefined && params.search !== null && String(params.search).trim() !== '') {
        const res = await ops.callTool(
          rec,
          'mcc_inventory_search',
          pickDefined({
            query: String(params.search),
            maxCount: clamp(optNumber(params, 'maxCount', 50), 1, 500),
            exactMatch: !!params.exactMatch,
            includeContainers: params.includeContainers !== false,
          }),
          { signal, timeoutMs: 20000 }
        );
        return { ok: true, result: compactInventorySearch(res?.data) };
      }
      const inventoryId = Math.round(optNumber(params, 'inventoryId', 0));
      const res = await ops.callTool(rec, 'mcc_inventory_snapshot', { inventoryId }, { signal, timeoutMs: 20000 });
      const d = res?.data || {};
      return {
        ok: true,
        result: {
          inventoryId: d.id ?? inventoryId,
          type: d.type ?? null,
          title: d.title ?? null,
          ...compactInventory(d),
        },
      };
    }

    case 'container': {
      const op = String(
        params.op ?? params.containerAction ?? params.operation ?? params.container_action ?? params.subaction ?? ''
      ).toLowerCase();
      if (!op) throw fail('bad_request', 'container needs op: open|close|click|deposit|withdraw.');
      if (op === 'open') {
        const res = await ops.callTool(
          rec,
          'mcc_container_open_at',
          pickDefined({
            x: Math.round(needNumber(params, 'x')),
            y: Math.round(needNumber(params, 'y')),
            z: Math.round(needNumber(params, 'z')),
            timeoutMs: optNumber(params, 'timeoutMs', 0),
            closeCurrent: params.closeCurrent !== false,
          }),
          { signal, timeoutMs: toolTimeout(ops, optNumber(params, 'timeoutMs', 0)) }
        );
        return { ok: true, result: shrinkData(res?.data, { maxArray: 12 }) };
      }
      if (op === 'close') {
        const res = await ops.callTool(
          rec,
          'mcc_container_close',
          pickDefined({
            inventoryId: Math.round(optNumber(params, 'inventoryId', -1)),
            timeoutMs: optNumber(params, 'timeoutMs', 0),
          }),
          { signal, timeoutMs: 25000 }
        );
        return { ok: true, result: shrinkData(res?.data, { maxArray: 10 }) };
      }
      if (op === 'click') {
        const slotId = Math.round(needNumber(params, 'slotId'));
        const actionType = optString(params, 'windowAction', optString(params, 'actionType', 'LeftClick'));
        const res = await ops.callTool(
          rec,
          'mcc_inventory_window_action',
          pickDefined({
            inventoryId: Math.round(optNumber(params, 'inventoryId', 0)),
            slotId,
            actionType,
          }),
          { signal, timeoutMs: 20000 }
        );
        return { ok: true, result: shrinkData(res?.data, { maxArray: 10 }) };
      }
      if (op === 'deposit' || op === 'withdraw') {
        const item = requireString(params, 'item');
        const count = Math.round(optNumber(params, 'count', 1));
        if (!Number.isFinite(count) || count <= 0) throw fail('bad_request', 'count must be a positive integer.');
        const tool = op === 'deposit' ? 'mcc_container_deposit_item' : 'mcc_container_withdraw_item';
        const res = await ops.callTool(
          rec,
          tool,
          pickDefined({
            itemType: item,
            count,
            inventoryId: Math.round(optNumber(params, 'inventoryId', -1)),
            preferLargestStack: params.preferLargestStack !== false,
          }),
          { signal, timeoutMs: 25000 }
        );
        return { ok: true, result: shrinkData(res?.data, { maxArray: 10 }) };
      }
      throw fail('bad_request', `Unknown container op "${op}".`, 'Use open|close|click|deposit|withdraw.');
    }

    case 'drop': {
      const item = requireString(params, 'item');
      const count = Math.round(optNumber(params, 'count', 1));
      if (!Number.isFinite(count) || count <= 0) throw fail('bad_request', 'count must be a positive integer.');
      const res = await ops.callTool(
        rec,
        'mcc_inventory_drop_item',
        pickDefined({
          itemType: item,
          count,
          inventoryId: Math.round(optNumber(params, 'inventoryId', 0)),
          preferStack: !!params.preferStack,
        }),
        { signal, timeoutMs: 20000 }
      );
      return { ok: true, result: shrinkData(res?.data, { maxArray: 10 }) };
    }

    case 'pickup': {
      const item = requireString(params, 'item');
      const timeoutMs = clamp(optNumber(params, 'timeoutMs', 15000), 1000, 300000);
      const res = await ops.callTool(
        rec,
        'mcc_items_pickup',
        pickDefined({
          itemType: item,
          radius: optNumber(params, 'radius', 16),
          maxItems: clamp(optNumber(params, 'maxItems', optNumber(params, 'count', 20)), 1, 200),
          allowUnsafe: !!params.allowUnsafe,
          timeoutMs,
        }),
        { signal, timeoutMs: toolTimeout(ops, timeoutMs + 20000) }
      );
      return { ok: true, result: shrinkData(res?.data, { maxArray: 15 }) };
    }

    case 'respawn': {
      const res = await ops.callTool(rec, 'mcc_respawn', {}, { signal, timeoutMs: 15000 });
      return { ok: true, result: shrinkData(res?.data, { maxArray: 10 }) };
    }

    case 'disconnect':
    case 'quit': {
      manager.removeDesired([rec.id]);
      ops.jobs.cancelAccount(rec.id, 'disconnect');
      try {
        await ops.callTool(rec, action === 'quit' ? 'mcc_quit_client' : 'mcc_disconnect', {}, { signal, timeoutMs: 3000 });
      } catch (err) {
        if (isCancelled(err)) throw err;
        ops.logger.debug(`account ${rec.id}: ${action} tool call ended with: ${truncate(err.message || String(err), 160)}`);
      }
      await manager.stopAccounts([rec.id], { reason: 'disconnect' });
      return { ok: true, result: { [action]: true, phase: manager.getRecord(rec.id)?.phase ?? 'stopped' } };
    }

    case 'sneak': {
      const enabled = params.enabled === undefined ? true : !!params.enabled;
      const res = await ops.callTool(rec, 'mcc_toggle_sneak', { enabled }, { signal, timeoutMs: 15000 });
      return { ok: true, result: shrinkData(res?.data, { maxArray: 10 }) };
    }

    case 'sprint': {
      const enabled = params.enabled === undefined ? true : !!params.enabled;
      const res = await ops.callTool(rec, 'mcc_toggle_sprint', { enabled }, { signal, timeoutMs: 15000 });
      return { ok: true, result: shrinkData(res?.data, { maxArray: 10 }) };
    }

    case 'hotbar': {
      const slot = Math.round(needNumber(params, 'slot'));
      if (!Number.isInteger(slot) || slot < 1 || slot > 9) throw fail('bad_request', 'slot must be 1-9.');
      const res = await ops.callTool(rec, 'mcc_change_hotbar_slot', { slot }, { signal, timeoutMs: 15000 });
      return { ok: true, result: shrinkData(res?.data, { maxArray: 10 }) };
    }

    case 'raycast': {
      const res = await ops.callTool(
        rec,
        'mcc_raycast_block',
        pickDefined({
          maxDistance: clamp(optNumber(params, 'maxDistance', 8), 0.5, 256),
          includeNeighbors: !!params.includeNeighbors,
        }),
        { signal, timeoutMs: 15000 }
      );
      return { ok: true, result: shrinkData(res?.data, { maxArray: 10 }) };
    }

    case 'animation': {
      const res = await ops.callTool(
        rec,
        'mcc_animation',
        { hand: optString(params, 'hand', 'MainHand') },
        { signal, timeoutMs: 15000 }
      );
      return { ok: true, result: shrinkData(res?.data, { maxArray: 10 }) };
    }

    case 'run_internal': {
      let command = requireString(params, 'command');
      if (command.startsWith('/')) command = command.slice(1);
      const res = await ops.callTool(rec, 'mcc_run_internal_command', { command }, { signal, timeoutMs: 20000 });
      return { ok: true, result: shrinkData(res?.data, { maxArray: 15 }) };
    }

    case 'mcp': {
      const tool = requireString(params, 'tool');
      if (!/^mcc_[a-z0-9_]+$/i.test(tool)) {
        throw fail('bad_request', 'mcp.tool must be an MCC tool name like "mcc_move_to".', 'Use action "list_tools" to discover names.');
      }
      const args = params.args && typeof params.args === 'object' && !Array.isArray(params.args) ? params.args : {};
      const policy = ops.manager.policy;
      if (policy) {
        if (tool === 'mcc_dig_block') policy.assertDig(rec, { ...args, allowBase: params.allowBase });
        else if (tool === 'mcc_place_block') {
          policy.assertPlace(rec, { ...args, allowBase: params.allowBase, allowOutsideBase: params.allowOutsideBase });
        } else if (tool === 'mcc_send_chat') {
          policy.assertChat(rec, String(args.text ?? args.message ?? ''), { allowPublic: params.allowPublic === true });
        }
      }
      const res = await ops.callTool(rec, tool, args, { signal });
      return {
        ok: true,
        result: res?.data === undefined || res?.data === null ? null : shrinkData(res.data, { maxArray: 30, maxString: 1500 }),
        ...(res?.message ? { note: res.message } : {}),
      };
    }

    case 'stop_macro':
    case 'stop': {
      const cancelled = ops.jobs.cancelAccount(rec.id, 'stop_action');
      return {
        ok: true,
        result: { stopped: cancelled.length > 0, jobId: cancelled[0]?.id ?? null },
        ...(cancelled.length ? {} : { note: 'No macro/action job was running for this account.' }),
      };
    }

    default:
      throw fail(
        'unknown_action',
        `Unknown action "${action}".`,
        `Known actions: ${ACTION_NAMES.filter((a) => a !== 'stop_macro' && a !== 'stop').join(', ')}.`
      );
  }
}
