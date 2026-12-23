// Storage/chest organisation for the base.
//
// Memory schema (memory.storage):
// {
//   categories: { "矿石": ["Diamond", "IronIngot", ...], "食物": ["Bread", ...] },
//   chests: [{ name, area, x, y, z, category, items? }]
// }
// A chest accepts an item when chest.items includes it or when categories[chest.category]
// includes it. Items with no target chest are left in place (never dropped).
//
// All container opens use a safe hand (empty hotbar slot or a tool) so using a
// block to open a chest cannot accidentally place a block. Pathfinding is not
// used here; the chest must be within reach (about 6 blocks). The AI travels to
// each area first.
import { fail, isCancelled } from './errors.js';
import { truncate } from './util.js';

const HOTBAR_FIRST = 36;
const HOTBAR_LAST = 44;
const REACH = 6.5;

function fin(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function normItem(v) {
  return String(v ?? '').toLowerCase().replace(/[\s_-]/g, '');
}

function isToolType(type) {
  return /pickaxe|axe|shovel|sword|hoe|shears|bow|crossbow|trident|flint_and_steel/i.test(String(type || ''));
}

function isShulkerType(type) {
  return /shulker/i.test(String(type || ''));
}

function normalizeStorage(memory) {
  const raw = memory?.storage ?? memory?.storageSystem ?? {};
  const categories = {};
  const rawCats = raw.categories && typeof raw.categories === 'object' ? raw.categories : {};
  for (const [name, list] of Object.entries(rawCats)) {
    if (Array.isArray(list)) categories[name] = list.map((x) => String(x));
  }
  let rawChests = raw.chests ?? raw.boxes ?? [];
  if (!Array.isArray(rawChests) && rawChests && typeof rawChests === 'object') {
    rawChests = Object.entries(rawChests).map(([name, v]) => ({ name, ...(v && typeof v === 'object' ? v : {}) }));
  }
  const chests = [];
  const seenNames = new Set();
  for (const c of Array.isArray(rawChests) ? rawChests : []) {
    if (!c || typeof c !== 'object') continue;
    const x = fin(c.x); const y = fin(c.y); const z = fin(c.z);
    if (x === null || y === null || z === null) continue;
    let name = String(c.name || c.id || `chest_${chests.length + 1}`);
    if (seenNames.has(name)) {
      let n = 2;
      while (seenNames.has(`${name}#${n}`)) n += 1;
      name = `${name}#${n}`;
    }
    seenNames.add(name);
    chests.push({
      name,
      area: String(c.area || ''),
      x, y, z,
      category: c.category ? String(c.category) : '',
      items: Array.isArray(c.items) ? c.items.map(String) : [],
    });
  }
  return { categories, chests };
}

function chestAccepts(chest, itemType, config) {
  const item = normItem(itemType);
  if (!item) return null;
  if (chest.items && chest.items.some((x) => normItem(x) === item)) return true;
  if (chest.category && config.categories[chest.category]) {
    return config.categories[chest.category].some((x) => normItem(x) === item);
  }
  if (chest.category || chest.items?.length) return false;
  return null; // unclassified chest: leave items alone
}

function targetChest(itemType, config) {
  for (const chest of config.chests) {
    const accepts = chestAccepts(chest, itemType, config);
    if (accepts === true) return chest;
  }
  return null;
}

function playerPos(rec) {
  const p = rec.position || rec.stateData?.position || null;
  const x = fin(p?.x); const y = fin(p?.y); const z = fin(p?.z);
  return x === null || z === null ? null : { x, y, z };
}

function chestDistance(rec, chest) {
  const p = playerPos(rec);
  if (!p) return null;
  return Math.hypot(chest.x + 0.5 - p.x, chest.z + 0.5 - p.z);
}

async function snapshotPlayer(ops, rec, { signal }) {
  const res = await ops.callTool(rec, 'mcc_inventory_snapshot', { inventoryId: 0 }, { signal, timeoutMs: 12000 });
  return res?.data || {};
}

async function openChest(ops, rec, chest, { signal }) {
  const res = await ops.callTool(
    rec,
    'mcc_container_open_at',
    { x: chest.x, y: chest.y, z: chest.z, timeoutMs: 10000, closeCurrent: true },
    { signal, timeoutMs: 22000 }
  );
  const inv = res?.data?.inventory;
  if (!inv || !inv.id) {
    throw fail('storage_open_failed', `Could not open chest "${chest.name}" at (${chest.x},${chest.y},${chest.z}).`, 'Stand within about 6 blocks; do not break blocks. Check that it is a chest/barrel/shulker box.');
  }
  return { id: Number(inv.id), title: String(inv.title || ''), type: String(inv.type || ''), nonEmptySlots: Number(inv.nonEmptySlots || 0) };
}

async function closeChest(ops, rec, id, { signal }) {
  try {
    await ops.callTool(rec, 'mcc_container_close', { inventoryId: id, timeoutMs: 5000 }, { signal, timeoutMs: 12000 });
  } catch { /* best effort */ }
}

async function snapshotInventory(ops, rec, id, { signal }) {
  const res = await ops.callTool(rec, 'mcc_inventory_snapshot', { inventoryId: id }, { signal, timeoutMs: 12000 });
  return res?.data || {};
}

function summarizeContents(snapshot) {
  const slots = Array.isArray(snapshot?.slots) ? snapshot.slots : [];
  const counts = new Map();
  let used = 0;
  for (const s of slots) {
    if (!s || !s.type || /^air$/i.test(String(s.type))) continue;
    const type = String(s.type);
    const count = Number(s.count) || 0;
    if (count <= 0) continue;
    used += 1;
    counts.set(type, (counts.get(type) || 0) + count);
  }
  return {
    items: [...counts.entries()].map(([type, count]) => ({ type, count })).sort((a, b) => b.count - a.count),
    slotsUsed: used,
  };
}

/** Choose an empty hotbar slot (preferred) or a tool, and select it. */
async function ensureSafeHand(ops, rec, { signal }) {
  const snap = await snapshotPlayer(ops, rec, { signal });
  const slots = Array.isArray(snap.slots) ? snap.slots : [];
  const occupied = new Map();
  for (const s of slots) {
    if (s && s.type && !/^air$/i.test(String(s.type))) occupied.set(Number(s.slot), s);
  }
  let chosen = null;
  for (let slot = HOTBAR_FIRST; slot <= HOTBAR_LAST; slot++) {
    if (!occupied.has(slot)) { chosen = slot; break; }
  }
  let heldType = null;
  if (chosen === null) {
    for (let slot = HOTBAR_FIRST; slot <= HOTBAR_LAST; slot++) {
      const s = occupied.get(slot);
      if (s && isToolType(s.type)) { chosen = slot; heldType = String(s.type); break; }
    }
  }
  if (chosen === null) {
    throw fail('storage_no_safe_hand', 'No empty hotbar slot or safe tool is available to open a container without risking block placement.', 'Free a hotbar slot (or put a tool in the hotbar) and retry; do not break base blocks.');
  }
  await ops.callTool(rec, 'mcc_change_hotbar_slot', { slot: chosen - HOTBAR_FIRST + 1 }, { signal, timeoutMs: 8000 });
  return { slot: chosen, type: heldType };
}

async function deposit(ops, rec, id, itemType, count, { signal }) {
  const res = await ops.callTool(
    rec,
    'mcc_container_deposit_item',
    { itemType, count, inventoryId: id, preferLargestStack: true },
    { signal, timeoutMs: 20000 }
  );
  return res?.data?.success !== false;
}

async function withdraw(ops, rec, id, itemType, count, { signal }) {
  const res = await ops.callTool(
    rec,
    'mcc_container_withdraw_item',
    { itemType, count, inventoryId: id, preferLargestStack: true },
    { signal, timeoutMs: 20000 }
  );
  return res?.data?.success !== false;
}

async function discoverChests(ops, rec, radius, { signal }) {
  const found = [];
  const seen = new Set();
  for (const query of ['Chest', 'TrappedChest', 'Barrel', 'ShulkerBox']) {
    try {
      const res = await ops.callTool(rec, 'mcc_blocks_find', { query, radius, maxCount: 80, exactMatch: false }, { signal, timeoutMs: 15000 });
      for (const b of res?.data?.blocks || []) {
        const key = `${b.x},${b.y},${b.z}`;
        if (seen.has(key)) continue;
        const label = `${b.material || ''} ${b.typeLabel || ''}`;
        if (!/chest|barrel|shulker/i.test(label)) continue;
        seen.add(key);
        found.push({ name: `chest_${found.length + 1}`, area: 'discovered', x: Number(b.x), y: Number(b.y), z: Number(b.z), category: '', items: [] });
      }
    } catch {
      // Try the next block query.
    }
  }
  return found;
}

// ------------------------------------------------------------------ macros

export async function macroStorageScan(ops, rec, params, { signal }) {
  const config = normalizeStorage(ops.manager.memory || {});
  let chests = config.chests;
  if (params.area) chests = chests.filter((c) => c.area === String(params.area));
  if (!chests.length) {
    const radius = Math.max(4, Math.min(16, Number(params.radius) || 16));
    chests = await discoverChests(ops, rec, radius, { signal });
  }
  if (!chests.length) {
    return { chests: [], note: 'No storage chests found. Put chests into memory.storage.chests or stand near existing chests.' };
  }
  const includeContents = params.includeContents !== false;
  const maxChests = Math.max(1, Math.min(30, Number(params.maxChests) || 15));
  const out = [];
  let safe = null;
  for (const chest of chests.slice(0, maxChests)) {
    const dist = chestDistance(rec, chest);
    const item = { name: chest.name, area: chest.area, category: chest.category, x: chest.x, y: chest.y, z: chest.z, distance: dist === null ? null : Math.round(dist * 10) / 10 };
    if (!includeContents) { out.push(item); continue; }
    if (dist === null || dist > REACH) { out.push({ ...item, contents: null, skipped: 'too_far' }); continue; }
    try {
      if (!safe) safe = await ensureSafeHand(ops, rec, { signal });
      const opened = await openChest(ops, rec, chest, { signal });
      const snap = await snapshotInventory(ops, rec, opened.id, { signal });
      await closeChest(ops, rec, opened.id, { signal });
      const summary = summarizeContents(snap);
      out.push({ ...item, contents: summary.items, slotsUsed: summary.slotsUsed, containerTitle: truncate(opened.title, 60) });
    } catch (err) {
      if (isCancelled(err)) throw err;
      out.push({ ...item, contents: null, error: truncate(err?.message || String(err), 200) });
    }
  }
  return { chests: out, categories: config.categories };
}

async function playerStacks(ops, rec, { signal }) {
  const snap = await snapshotPlayer(ops, rec, { signal });
  const slots = Array.isArray(snap.slots) ? snap.slots : [];
  const stacks = [];
  for (const s of slots) {
    if (!s || !s.type || /^air$/i.test(String(s.type))) continue;
    const slot = Number(s.slot);
    if (slot < 9 || slot > 44) continue; // armor/crafting/offhand are left alone
    const count = Number(s.count) || 0;
    if (count <= 0) continue;
    stacks.push({ slot, type: String(s.type), count });
  }
  return stacks;
}

export async function macroStoragePut(ops, rec, params, { signal }) {
  const config = normalizeStorage(ops.manager.memory || {});
  if (!config.chests.length) throw fail('storage_not_configured', 'No storage chests are defined in memory.storage.chests.', 'Scan/define chests first; set memory.storage with categories and chest coordinates.');
  const safe = await ensureSafeHand(ops, rec, { signal });
  const stacks = await playerStacks(ops, rec, { signal });
  const allowShulker = params.allowShulker === true;
  const plan = new Map(); // chest -> Map(itemType -> count)
  const unmatched = [];
  for (const st of stacks) {
    if (st.slot === safe.slot) continue;
    if (!allowShulker && isShulkerType(st.type)) { unmatched.push({ type: st.type, count: st.count, reason: 'shulker_nbt_not_auto_moved' }); continue; }
    const chest = targetChest(st.type, config);
    if (!chest) { unmatched.push({ type: st.type, count: st.count, reason: 'no_matching_chest' }); continue; }
    const dist = chestDistance(rec, chest);
    if (dist === null || dist > REACH) { unmatched.push({ type: st.type, count: st.count, reason: `chest_too_far:${chest.name}` }); continue; }
    if (!plan.has(chest)) plan.set(chest, new Map());
    const m = plan.get(chest);
    m.set(st.type, (m.get(st.type) || 0) + st.count);
  }
  const moved = [];
  const errors = [];
  for (const [chest, items] of plan) {
    let opened;
    try {
      opened = await openChest(ops, rec, chest, { signal });
      for (const [type, count] of items) {
        try {
          const ok = await deposit(ops, rec, opened.id, type, count, { signal });
          if (ok) moved.push({ chest: chest.name, type, count });
          else errors.push({ chest: chest.name, type, count, error: 'deposit_failed' });
        } catch (err) {
          if (isCancelled(err)) throw err;
          errors.push({ chest: chest.name, type, count, error: truncate(err?.message || String(err), 160) });
        }
      }
    } catch (err) {
      if (isCancelled(err)) throw err;
      errors.push({ chest: chest.name, error: truncate(err?.message || String(err), 180) });
    } finally {
      if (opened) await closeChest(ops, rec, opened.id, { signal });
    }
  }
  return { moved, unmatched, errors };
}

export async function macroStorageTake(ops, rec, params, { signal }) {
  const itemType = String(params.item || params.itemType || '').trim();
  if (!itemType) throw fail('bad_request', 'storage_take needs item (e.g. "Diamond").');
  const count = Math.max(1, Number(params.count) || 64);
  const config = normalizeStorage(ops.manager.memory || {});
  if (!config.chests.length) throw fail('storage_not_configured', 'No storage chests are defined in memory.storage.chests.');
  const safe = await ensureSafeHand(ops, rec, { signal });
  const candidates = config.chests.filter((c) => chestAccepts(c, itemType, config) === true);
  const tried = [];
  let remaining = count;
  let got = 0;
  for (const chest of candidates) {
    const dist = chestDistance(rec, chest);
    if (dist === null || dist > REACH) { tried.push({ chest: chest.name, skipped: 'too_far' }); continue; }
    let opened;
    try {
      opened = await openChest(ops, rec, chest, { signal });
      const snap = await snapshotInventory(ops, rec, opened.id, { signal });
      const summary = summarizeContents(snap);
      const avail = summary.items.filter((i) => normItem(i.type) === normItem(itemType)).reduce((a, b) => a + b.count, 0);
      if (avail > 0) {
        const n = Math.min(remaining, avail);
        const ok = await withdraw(ops, rec, opened.id, summary.items.find((i) => normItem(i.type) === normItem(itemType)).type, n, { signal });
        if (ok) { got += n; remaining -= n; tried.push({ chest: chest.name, took: n }); }
        else tried.push({ chest: chest.name, error: 'withdraw_failed' });
      } else {
        tried.push({ chest: chest.name, took: 0 });
      }
    } catch (err) {
      if (isCancelled(err)) throw err;
      tried.push({ chest: chest.name, error: truncate(err?.message || String(err), 160) });
    } finally {
      if (opened) await closeChest(ops, rec, opened.id, { signal });
    }
    if (remaining <= 0) break;
  }
  return { item: itemType, requested: count, got, remaining, tried, safeHand: safe.type || 'empty' };
}

export async function macroStorageRebalance(ops, rec, params, { signal }) {
  const config = normalizeStorage(ops.manager.memory || {});
  if (!config.chests.length) throw fail('storage_not_configured', 'No storage chests are defined in memory.storage.chests.');
  const safe = await ensureSafeHand(ops, rec, { signal });
  const allowShulker = params.allowShulker === true;
  const reachable = config.chests.filter((c) => {
    const d = chestDistance(rec, c);
    return d !== null && d <= REACH;
  });
  if (reachable.length < 2) throw fail('storage_too_few_chests', 'Need at least two storage chests within reach to rebalance.', 'Travel to the storage area first.');
  const moved = [];
  const errors = [];
  const pending = new Map(); // target chest name -> {chest, items: Map}
  for (const source of reachable) {
    let opened;
    try {
      opened = await openChest(ops, rec, source, { signal });
      const snap = await snapshotInventory(ops, rec, opened.id, { signal });
      const summary = summarizeContents(snap);
      for (const it of summary.items) {
        if (!allowShulker && isShulkerType(it.type)) continue;
        const accepts = chestAccepts(source, it.type, config);
        if (accepts === null) continue; // unclassified source: leave untouched
        if (accepts === true) continue;
        const target = targetChest(it.type, config);
        if (!target || target.name === source.name) continue;
        const d = chestDistance(rec, target);
        if (d === null || d > REACH) continue;
        try {
          const ok = await withdraw(ops, rec, opened.id, it.type, it.count, { signal });
          if (ok) {
            if (!pending.has(target.name)) pending.set(target.name, { chest: target, items: new Map() });
            const m = pending.get(target.name).items;
            m.set(it.type, (m.get(it.type) || 0) + it.count);
            moved.push({ from: source.name, to: target.name, type: it.type, count: it.count });
          }
        } catch (err) {
          if (isCancelled(err)) throw err;
          errors.push({ from: source.name, type: it.type, error: truncate(err?.message || String(err), 160) });
        }
      }
    } catch (err) {
      if (isCancelled(err)) throw err;
      errors.push({ chest: source.name, error: truncate(err?.message || String(err), 180) });
    } finally {
      if (opened) await closeChest(ops, rec, opened.id, { signal });
    }
  }
  for (const { chest, items } of pending.values()) {
    let opened;
    try {
      opened = await openChest(ops, rec, chest, { signal });
      for (const [type, count] of items) {
        try {
          const ok = await deposit(ops, rec, opened.id, type, count, { signal });
          if (!ok) errors.push({ to: chest.name, type, count, error: 'deposit_failed' });
        } catch (err) {
          if (isCancelled(err)) throw err;
          errors.push({ to: chest.name, type, count, error: truncate(err?.message || String(err), 160) });
        }
      }
    } catch (err) {
      if (isCancelled(err)) throw err;
      errors.push({ chest: chest.name, error: truncate(err?.message || String(err), 180) });
    } finally {
      if (opened) await closeChest(ops, rec, opened.id, { signal });
    }
  }
  return { moved, errors, safeHand: safe.type || 'empty' };
}

export async function executeStorageMacro(ops, rec, name, params, ctx) {
  switch (name) {
    case 'storage_scan':
      return macroStorageScan(ops, rec, params, ctx);
    case 'storage_put':
      return macroStoragePut(ops, rec, params, ctx);
    case 'storage_take':
      return macroStorageTake(ops, rec, params, ctx);
    case 'storage_rebalance':
      return macroStorageRebalance(ops, rec, params, ctx);
    default:
      return null;
  }
}
