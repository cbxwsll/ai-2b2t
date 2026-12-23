// Compact observation building. Uses the bot state file for everything and
// augments with MCC MCP data only once the account is in main.
import { sleep } from './util.js';

const HOTBAR_SLOTS = [36, 37, 38, 39, 40, 41, 42, 43, 44];
const OFFHAND_SLOT = 45;
const OBSERVE_MCP_TIMEOUT_MS = 4000;

function isAir(type) {
  return !type || /^(air|cave_air|void_air)$/i.test(String(type));
}

function itemName(slot) {
  if (!slot || isAir(slot.type)) return null;
  return String(slot.type);
}

/**
 * Compact a player inventory snapshot into summary/hotbar/offhand.
 * Player inventory window slots: 36-44 hotbar, 45 offhand (MCC/protocol IDs).
 */
export function compactInventory(data) {
  const slots = Array.isArray(data?.slots) ? data.slots : [];
  const counts = new Map();
  for (const s of slots) {
    const name = itemName(s);
    if (!name) continue;
    counts.set(name, (counts.get(name) || 0) + (Number(s.count) || 0));
  }
  const summary = [...counts.entries()]
    .map(([item, count]) => ({ item, count }))
    .sort((a, b) => b.count - a.count || a.item.localeCompare(b.item))
    .slice(0, 24);
  const bySlot = new Map(slots.map((s) => [Number(s.slot), s]));
  const hotbar = [];
  for (let i = 0; i < HOTBAR_SLOTS.length; i++) {
    const s = bySlot.get(HOTBAR_SLOTS[i]);
    const name = itemName(s);
    if (name) hotbar.push({ slot: i + 1, item: name, count: Number(s.count) || 0 });
  }
  const off = bySlot.get(OFFHAND_SLOT);
  return {
    summary,
    hotbar,
    offhand: itemName(off) || null,
  };
}

export function compactInventorySearch(data) {
  const matches = Array.isArray(data?.matches) ? data.matches : [];
  return {
    query: data?.query ?? null,
    count: data?.count ?? matches.length,
    matches: matches.slice(0, 20).map((m) => ({
      item: m.itemType || m.type || null,
      count: m.count ?? null,
      slot: m.slot ?? null,
      inventoryId: m.inventoryId ?? null,
      hotbarSlot: m.hotbarSlot ?? null,
    })),
  };
}

export function compactChat(entries, chatCount = 15) {
  const list = Array.isArray(entries) ? entries : [];
  const out = [];
  for (const e of list.slice(-Math.max(0, chatCount))) {
    if (typeof e === 'string') {
      out.push({ kind: 'system', sender: null, text: e });
      continue;
    }
    const kind = String(e.kind || 'system');
    const text = e.message ?? e.text ?? '';
    out.push({
      kind,
      sender: e.sender ?? null,
      text: String(text),
    });
  }
  return out;
}

export function compactEvents(data, maxCount = 8) {
  const list = Array.isArray(data?.events) ? data.events : [];
  return list.slice(-maxCount).map((e) => {
    const item = { id: e.id ?? null, type: e.type ?? null };
    if (e.timestampUtc) item.at = e.timestampUtc;
    if (e.data !== undefined && e.data !== null) {
      const raw = JSON.stringify(e.data);
      item.data = raw.length > 300 ? { truncated: true, preview: raw.slice(0, 280) } : e.data;
    }
    return item;
  });
}

export function summarizeEntities(data, maxTypes = 12) {
  const list = Array.isArray(data?.entities) ? data.entities : [];
  const counts = new Map();
  for (const e of list) {
    const type = String(e.type || 'Unknown');
    if (/^(Player|Item|ExperienceOrb|XPOrb)$/i.test(type)) continue;
    counts.set(type, (counts.get(type) || 0) + 1);
  }
  return [...counts.entries()]
    .map(([type, count]) => ({ type, count }))
    .sort((a, b) => b.count - a.count || a.type.localeCompare(b.type))
    .slice(0, maxTypes);
}

function round(n, digits = 1) {
  const p = 10 ** digits;
  return Math.round(Number(n) * p) / p;
}

export function compactPlayers(data, selfPosition, maxPlayers = 10) {
  const list = Array.isArray(data?.players) ? data.players : [];
  const px = Number(selfPosition?.x);
  const py = Number(selfPosition?.y);
  const pz = Number(selfPosition?.z);
  const haveSelf = Number.isFinite(px) && Number.isFinite(py) && Number.isFinite(pz);
  const out = [];
  for (const p of list) {
    const x = Number(p.x);
    const y = Number(p.y);
    const z = Number(p.z);
    const hasCoords = Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z);
    let distance = null;
    if (hasCoords && haveSelf) distance = Math.sqrt((x - px) ** 2 + (y - py) ** 2 + (z - pz) ** 2);
    if (hasCoords) out.push({ name: p.name || p.displayName || '?', distance: distance === null ? null : round(distance), x: round(x), y: round(y), z: round(z) });
    else out.push({ name: p.name || p.displayName || '?', distance: null });
  }
  out.sort((a, b) => {
    if (a.distance === null && b.distance === null) return 0;
    if (a.distance === null) return 1;
    if (b.distance === null) return -1;
    return a.distance - b.distance;
  });
  return out.slice(0, maxPlayers);
}

function asObject(value) {
  const r = { ok: false };
  Promise.resolve(value).then(
    (v) => {
      r.ok = true;
      r.value = v;
    },
    (e) => {
      r.ok = false;
      r.error = e;
    }
  );
  return r;
}

/**
 * Build a compact observation for an account.
 * @param {object} ops RunnerOps (needs callTool, manager)
 * @param {object} rec account runtime record
 * @param {object} params { includeInventory?, includePlayers?, includeEvents?, chatCount?, privateMessageCount? }
 */
export async function buildObservation(ops, rec, params = {}) {
  const manager = ops.manager;
  const config = ops.config;
  const chatCount = Math.min(50, Math.max(0, params.chatCount === undefined ? 10 : Number(params.chatCount) || 0));
  const privateMessageCount = Math.min(50, Math.max(0, params.privateMessageCount === undefined ? 3 : Number(params.privateMessageCount) || 0));
  // Defaults are intentionally off: inventory/players/events repeated on every
  // observation made the AI context and DSH transcript huge.
  const includeInventory = params.includeInventory === true;
  const includePlayers = params.includePlayers === true;
  const includeEvents = params.includeEvents === true;

  const account = {
    id: rec.id,
    name: rec.name,
    role: rec.role,
    phase: rec.phase,
    server: rec.server || 'unknown',
    queuePosition: rec.phase === 'queue' ? rec.queuePosition ?? null : null,
  };
  const login = {
    prompt: rec.prompt || 'none',
    quizQuestion: rec.quizQuestion ?? null,
    answer: rec.lastAnswer ?? null,
    queuePosition: rec.queuePosition ?? null,
  };

  const obs = {
    account,
    position: rec.position || null,
    health: rec.health ?? null,
    food: rec.food ?? null,
    saturation: rec.saturation ?? null,
    login,
    jobs: ops.jobs ? ops.jobs.runningList().filter((j) => j.accountId === rec.id) : [],
  };
  if (rec.warnings && rec.warnings.length) obs.warnings = rec.warnings.slice(-3);
  if (rec.lastError) obs.lastError = rec.lastError;
  if (privateMessageCount > 0 && Array.isArray(rec.dmLog) && rec.dmLog.length) {
    obs.privateMessages = rec.dmLog.slice(-privateMessageCount);
  }
  const threats = rec.stateData?.threats;
  if (threats && typeof threats === 'object' && Object.keys(threats).length) obs.threats = threats;
  if (Array.isArray(rec.stateData?.recentDamage) && rec.stateData.recentDamage.length) {
    obs.recentDamage = rec.stateData.recentDamage.slice(-3);
  }
  if (rec.retryAt && !['main', 'queue', 'launching', 'connecting', 'login', 'register', 'compass'].includes(rec.phase)) {
    obs.retryAt = rec.retryAt;
  }

  const mcpPossible = rec.phase === 'main' && rec.child && rec.child.exitCode === null;
  if (!mcpPossible) {
    obs.mcpAvailable = false;
    return obs;
  }

  const signal = params.signal;
  const call = (tool, args) =>
    ops.callTool(rec, tool, args, { timeoutMs: OBSERVE_MCP_TIMEOUT_MS, signal });

  const tasks = [
    call('mcc_player_state', {}).then(
      (res) => {
        const d = res?.data || {};
        manager.applyPlayerState(rec, d);
        return { kind: 'player', d };
      },
      (err) => ({ kind: 'player', error: err })
    ),
  ];
  if (chatCount > 0) {
    tasks.push(
      call('mcc_chat_history', { maxCount: chatCount, includeJson: false }).then(
        (res) => ({ kind: 'chat', d: res?.data || {} }),
        (err) => ({ kind: 'chat', error: err })
      )
    );
  }
  if (includeInventory) {
    tasks.push(
      call('mcc_inventory_snapshot', { inventoryId: 0 }).then(
        (res) => ({ kind: 'inventory', d: res?.data || {} }),
        (err) => ({ kind: 'inventory', error: err })
      )
    );
  }
  if (includePlayers) {
    tasks.push(
      call('mcc_players_detailed', { includeSelf: false, includeCoordinates: true }).then(
      (res) => ({ kind: 'players', d: res?.data || {} }),
        (err) => ({ kind: 'players', error: err })
      )
    );
  }
  tasks.push(
    call('mcc_entities_list', { radius: 48, maxCount: 100 }).then(
      (res) => ({ kind: 'entities', d: res?.data || {} }),
      (err) => ({ kind: 'entities', error: err })
    )
  );
  if (includeEvents) {
    tasks.push(
      call('mcc_recent_events', { maxCount: 8 }).then(
        (res) => ({ kind: 'events', d: res?.data || {} }),
        (err) => ({ kind: 'events', error: err })
      )
    );
  }

  const results = await Promise.all(tasks);
  let mcpOk = 0;
  let mcpFailed = 0;
  for (const r of results) {
    if (r.error) {
      mcpFailed += 1;
      continue;
    }
    mcpOk += 1;
    if (r.kind === 'player') {
      const d = r.d;
      if (Number.isFinite(Number(d.health))) obs.health = Number(d.health);
      if (Number.isFinite(Number(d.saturation))) obs.saturation = Number(d.saturation);
      if (Number.isFinite(Number(d.food))) obs.food = Number(d.food);
      if (d.location && obs.position) {
        obs.position = {
          x: Number(d.location.x),
          y: Number(d.location.y),
          z: Number(d.location.z),
          dimension: d.dimension || rec.position?.dimension || 'minecraft:overworld',
        };
      } else if (d.location) {
        obs.position = {
          x: Number(d.location.x),
          y: Number(d.location.y),
          z: Number(d.location.z),
          dimension: rec.position?.dimension || 'minecraft:overworld',
        };
      }
    } else if (r.kind === 'chat') {
      const entries = r.d.entries || [];
      manager.scanChatForWarnings(rec, entries);
      obs.chat = compactChat(entries, chatCount);
    } else if (r.kind === 'inventory') {
      obs.inventory = compactInventory(r.d);
    } else if (r.kind === 'players') {
      obs.nearbyPlayers = compactPlayers(r.d, obs.position, 5);
    } else if (r.kind === 'entities') {
      obs.entities = summarizeEntities(r.d, 12);
    } else if (r.kind === 'events') {
      obs.events = compactEvents(r.d, 8);
    }
  }
  obs.mcpAvailable = mcpOk > 0;
  if (mcpFailed > 0 && mcpOk === 0) obs.mcpNote = 'MCP calls failed; state-file data only';
  return obs;
}

export { HOTBAR_SLOTS, OFFHAND_SLOT, OBSERVE_MCP_TIMEOUT_MS };
