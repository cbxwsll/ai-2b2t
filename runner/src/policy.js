// Safety + automatic policy for the 2b2t.xin bot.
//
// - Base protection: no digging/placing inside the base unless explicitly allowed.
// - No surface building outside the base unless explicitly allowed.
// - Supply trips: mining is refused within 10,000 blocks of the base unless allowed.
// - Private chat: public chat is blocked by default; sensitive coordinates/secrets
//   are never sent. Incoming "来自 X: ..." messages are parsed as /tell.
// - Pearl points: known players can trigger a pearl lever; the bot paths there
//   (within 100 blocks, never digging blocks) and right-clicks the lever.
// - Auto defence: hostile mobs are attacked; players are retaliated against only
//   after 3+ hits and for 10 minutes (threats come from the MCC bot state).
import { fail } from './errors.js';
import { sleep, truncate } from './util.js';

const HOSTILE_TYPES = new Set([
  'zombie', 'zombievillager', 'husk', 'drowned', 'skeleton', 'stray', 'bogged',
  'witherskeleton', 'creeper', 'spider', 'cavespider', 'slime', 'magmacube',
  'blaze', 'ghast', 'phantom', 'witch', 'pillager', 'vindicator', 'evoker',
  'ravager', 'vex', 'guardian', 'elderguardian', 'shulker', 'silverfish',
  'endermite', 'zoglin', 'hoglin', 'warden', 'breeze', 'piglinbrute',
  'skeletonhorse', 'zombiehorse', 'giant',
]);

const HOSTILE_KEYWORDS = [
  'zombie', 'skeleton', 'creeper', 'spider', 'slime', 'blaze', 'ghast',
  'phantom', 'witch', 'pillager', 'vindicator', 'evoker', 'ravager', 'vex',
  'guardian', 'shulker', 'silverfish', 'endermite', 'zoglin', 'hoglin',
  'warden', 'breeze', 'bogged', 'drowned', 'husk', 'stray',
];

const DM_RE = /^来自\s+(.+?)[:：]\s*(.*)$/;
const PRIVATE_RE = /^\/(tell|msg|w|s|whisper|t)\s+(\S+)\s+([\s\S]+)$/i;
const NUM3_RE = /(-?\d+(?:\.\d+)?)[\s,，]+(-?\d+(?:\.\d+)?)[\s,，]+(-?\d+(?:\.\d+)?)/g;
const NUM_RE = /-?\d+(?:\.\d+)?/g;
const SENSITIVE_WORDS = /基地|坐标|家里|家的|地狱|传送门|珍珠|base|home|coords|portal|nether|pearl/i;

function fin(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function firstFin(...values) {
  for (const v of values) {
    const n = fin(v);
    if (n !== null) return n;
  }
  return null;
}

function normRegions(memory) {
  const base = memory && typeof memory.base === 'object' && memory.base ? memory.base : {};
  let raw = base.regions ?? base.region ?? [];
  if (!Array.isArray(raw)) raw = [raw];
  const out = [];
  for (const r of raw) {
    if (!r || typeof r !== 'object') continue;
    const minX = firstFin(r.minX, r.x1, r.x, r.min?.x);
    const maxX = firstFin(r.maxX, r.x2, r.x, r.max?.x);
    const minZ = firstFin(r.minZ, r.z1, r.z, r.min?.z);
    const maxZ = firstFin(r.maxZ, r.z2, r.z, r.max?.z);
    if (minX === null || maxX === null || minZ === null || maxZ === null) continue;
    const minY = firstFin(r.minY, r.y1, r.min?.y);
    const maxY = firstFin(r.maxY, r.y2, r.max?.y);
    out.push({
      name: String(r.name || base.name || 'base'),
      minX: Math.min(minX, maxX), maxX: Math.max(minX, maxX),
      minY: minY === null ? null : Math.min(minY, maxY ?? minY),
      maxY: maxY === null ? null : Math.max(maxY ?? minY, maxY),
      minZ: Math.min(minZ, maxZ), maxZ: Math.max(minZ, maxZ),
    });
  }
  return out;
}

function normPoints(memory) {
  const raw = memory?.pearlPoints ?? memory?.pearl_points ?? {};
  const out = [];
  if (Array.isArray(raw)) {
    for (const p of raw) {
      if (!p || typeof p !== 'object') continue;
      const x = firstFin(p.x, p.lever?.x); const y = firstFin(p.y, p.lever?.y); const z = firstFin(p.z, p.lever?.z);
      if (x === null || y === null || z === null) continue;
      out.push({ name: String(p.name || p.id || `point${out.length + 1}`), x, y, z });
    }
    return out;
  }
  if (raw && typeof raw === 'object') {
    for (const [name, v] of Object.entries(raw)) {
      if (!v || typeof v !== 'object') continue;
      const x = firstFin(v.x, v.lever?.x); const y = firstFin(v.y, v.lever?.y); const z = firstFin(v.z, v.lever?.z);
      if (x === null || y === null || z === null) continue;
      out.push({ name, x, y, z });
    }
  }
  return out;
}

function pointInRegion(r, x, y, z, margin = 0) {
  if (x < r.minX - margin || x > r.maxX + margin || z < r.minZ - margin || z > r.maxZ + margin) return false;
  if (r.minY !== null && y !== null && (y < r.minY - margin || y > r.maxY + margin)) return false;
  return true;
}

function distToRegion(r, x, z) {
  const dx = x < r.minX ? r.minX - x : x > r.maxX ? x - r.maxX : 0;
  const dz = z < r.minZ ? r.minZ - z : z > r.maxZ ? z - r.maxZ : 0;
  return Math.hypot(dx, dz);
}

function normType(t) {
  return String(t || '').toLowerCase().replace(/[\s_-]/g, '');
}

function isHostileType(type) {
  const t = normType(type);
  if (!t) return false;
  if (HOSTILE_TYPES.has(t)) return true;
  return HOSTILE_KEYWORDS.some((k) => t.includes(k));
}

export class Policy {
  constructor({ runner, manager, config, logger }) {
    this.runner = runner;
    this.manager = manager;
    this.config = config;
    this.logger = logger;
    this.timer = null;
    this.tickBusy = false;
    this.lastChat = new Map();
    this.lastDefense = new Map();
    this.lastTotem = new Map();
    this.lastPearlTrigger = new Map();
    this.chatSeen = new Map();
    this.startedAt = Date.now();
  }

  start() {
    if (this.timer) return;
    this.timer = setInterval(() => {
      this.tick().catch((err) => this.logger?.warn?.('policy tick failed:', err?.message || String(err)));
    }, 1000);
    this.timer.unref?.();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  get memory() {
    return this.manager.memory || {};
  }

  regions() {
    return normRegions(this.memory);
  }

  points() {
    return normPoints(this.memory);
  }

  knownPlayers() {
    const names = new Set();
    for (const a of this.manager.catalog || []) {
      if (a.name) names.add(String(a.name));
    }
    const raw = this.memory.knownPlayers ?? this.memory.known_players ?? [];
    for (const n of Array.isArray(raw) ? raw : [raw]) {
      if (typeof n === 'string' && n.trim()) names.add(n.trim());
    }
    return names;
  }

  secrets() {
    const out = new Set();
    for (const a of this.manager.catalog || []) {
      if (a.password && String(a.password).length >= 4) out.add(String(a.password));
    }
    for (const s of [this.config.runnerToken]) if (s && String(s).length >= 8) out.add(String(s));
    const raw = this.memory.sensitive ?? [];
    for (const s of Array.isArray(raw) ? raw : [raw]) {
      if (typeof s === 'string' && s.trim()) out.add(s.trim());
    }
    return out;
  }

  inBase(x, y, z, margin = 0) {
    return this.regions().some((r) => pointInRegion(r, x, y, z, margin));
  }

  distanceToBase(x, z) {
    const regs = this.regions();
    if (!regs.length) return Infinity;
    return Math.min(...regs.map((r) => distToRegion(r, x, z)));
  }

  nearSensitive(x, y, z, radius = 256) {
    if (this.inBase(x, y, z, radius)) return true;
    for (const p of this.points()) {
      if (Math.hypot(p.x - x, p.z - z) <= radius) return true;
    }
    return false;
  }

  sensitiveReason(text, { known = false } = {}) {
    const s = String(text || '');
    for (const secret of this.secrets()) {
      if (secret && s.includes(secret)) return 'secret';
    }
    const nums = s.match(NUM_RE) || [];
    for (const m of s.matchAll(NUM3_RE)) {
      const x = Number(m[1]); const y = Number(m[2]); const z = Number(m[3]);
      if (this.nearSensitive(x, y, z, 256)) return 'base_or_pearl_coordinates';
    }
    if (SENSITIVE_WORDS.test(s) && nums.length > 0) return 'sensitive_topic_with_numbers';
    if (!known && nums.length >= 2) return 'coordinates_to_stranger';
    return null;
  }

  assertChat(rec, text, { allowPublic = false } = {}) {
    const raw = String(text || '').trim();
    if (!raw) throw fail('bad_request', 'message is empty');
    const m = PRIVATE_RE.exec(raw);
    if (!m) {
      if (!allowPublic) {
        throw fail(
          'public_chat_blocked',
          'Public chat is disabled by default on this bot.',
          'Use /tell <player> <message> (private) instead; only pass allowPublic:true if the user explicitly asked for public chat.'
        );
      }
      const reason = this.sensitiveReason(raw, { known: false });
      if (reason) {
        throw fail('sensitive_info', `Refusing to send sensitive information (${reason}).`, 'Sensitive base/pearl/secret information must stay in cloud memory and must never be sent in chat.');
      }
      return;
    }
    const recipient = m[2].trim();
    const body = m[3].trim();
    const known = this.knownPlayers().has(recipient);
    const reason = this.sensitiveReason(body, { known });
    if (reason) {
      throw fail(
        'sensitive_info',
        `Refusing to send sensitive information (${reason}) to ${recipient}.`,
        'Never send base/pearl/secret information; keep it in cloud memory.'
      );
    }
  }

  assertDig(rec, params = {}) {
    const x = fin(params.x); const y = fin(params.y); const z = fin(params.z);
    if (x === null || y === null || z === null) return;
    if (this.inBase(x, y, z, 8) && params.allowBase !== true) {
      throw fail(
        'base_protected',
        `Refusing to break a block inside/at the base (${Math.round(x)}, ${Math.round(y)}, ${Math.round(z)}).`,
        'Pathfinding never digs blocks. For deliberate base work, the user must ask for it and you must pass allowBase:true.'
      );
    }
  }

  assertPlace(rec, params = {}) {
    const x = fin(params.x); const y = fin(params.y); const z = fin(params.z);
    if (x === null || y === null || z === null) return;
    if (this.inBase(x, y, z, 4)) {
      if (params.allowBase !== true) {
        throw fail(
          'base_protected',
          `Refusing to place a block at the base (${Math.round(x)}, ${Math.round(y)}, ${Math.round(z)}) without explicit permission.`,
          'For deliberate base building/expansion, pass allowBase:true only after the user asked for it.'
        );
      }
      return;
    }
    if (params.allowOutsideBase !== true) {
      throw fail(
        'place_outside_base',
        'Refusing to place a block outside the base/surface by default.',
        'Never place blocks on the surface or outside the base unless the user explicitly asked; then pass allowOutsideBase:true.'
      );
    }
  }

  assertMine(rec, params = {}) {
    const regs = this.regions();
    if (!regs.length) return;
    const pos = rec.position || rec.stateData?.position || null;
    const x = fin(pos?.x); const z = fin(pos?.z);
    if (x === null || z === null) return;
    const dist = this.distanceToBase(x, z);
    if (this.inBase(x, pos?.y ?? 64, z, 8) && params.allowBase !== true) {
      throw fail(
        'base_protected',
        'Refusing to mine while standing inside the base without explicit permission.',
        'For base-local resource gathering the user must explicitly ask; pass allowBase:true.'
      );
    }
    if (dist < 10000 && params.allowNearBase !== true) {
      throw fail(
        'supply_too_close',
        `Supply gathering is blocked within 10,000 blocks of the base (current distance about ${Math.round(dist)}).`,
        'Travel at least 10,000 blocks away from the base first. Use allowNearBase:true only for a deliberate local/base-construction errand.'
      );
    }
  }

  async startPearl(rec, point, sender) {
    const busy = this.runner.jobs.runningFor(rec.id);
    if (busy) {
      await this.safeTell(rec, sender, '正在忙，稍后再试');
      return;
    }
    const reply = `正在前往${point.name}拉杆`;
    this.safeTell(rec, sender, reply).catch(() => {});
    // Start the macro in the background; do not block the policy loop.
    this.runner.router
      .macro({
        accountId: rec.id,
        name: 'pearl_go',
        params: { name: point.name, x: point.x, y: point.y, z: point.z, sender },
      })
      .catch((err) => {
        this.logger?.warn?.(`pearl_go failed for ${rec.id}: ${truncate(err?.message || String(err), 200)}`);
        this.safeTell(rec, sender, '拉珍珠失败，请稍后再试').catch(() => {});
      });
  }

  async safeTell(rec, to, message) {
    const text = `/tell ${to} ${String(message || '').replace(/[\r\n]+/g, ' ').trim()}`;
    const slot = await this.manager.acquireChatSlot(rec, text);
    if (slot.status !== 'sent') return;
    await this.manager.callTool(rec, 'mcc_send_chat', { text }, { timeoutMs: 12000 });
  }

  async pollChat(rec, now) {
    if (now - (this.lastChat.get(rec.id) || 0) < 1400) return;
    this.lastChat.set(rec.id, now);
    if (!rec.child || rec.child.exitCode !== null) return;
    let entries;
    try {
      const res = await this.manager.callTool(rec, 'mcc_chat_history', { maxCount: 40, includeJson: false }, { timeoutMs: 9000 });
      entries = res?.data?.entries || [];
    } catch {
      return;
    }
    if (!Array.isArray(entries)) return;
    let seen = this.chatSeen.get(rec.id);
    if (!seen) {
      seen = new Set();
      this.chatSeen.set(rec.id, seen);
    }
    this.manager.scanChatForWarnings(rec, entries);
    for (const e of entries) {
      const text = String(e?.text ?? e?.message ?? '').trim();
      if (!text) continue;
      const key = `${e?.timestampUtc || ''}|${text}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const dm = DM_RE.exec(text);
      if (!dm) continue;
      const sender = dm[1].trim();
      const message = dm[2].trim();
      const known = this.knownPlayers().has(sender);
      if (!Array.isArray(rec.dmLog)) rec.dmLog = [];
      rec.dmLog.push({ at: new Date().toISOString(), from: sender, message: truncate(message, 300), known });
      if (rec.dmLog.length > 30) rec.dmLog.splice(0, rec.dmLog.length - 30);
      this.manager.emit('event', { kind: 'chat', event: 'dm', accountId: rec.id, from: sender, known, message: truncate(message, 200), at: new Date().toISOString() });
      if (known) await this.maybePearl(rec, sender, message);
    }
    if (seen.size > 400) {
      const arr = [...seen];
      arr.splice(0, arr.length - 200);
      this.chatSeen.set(rec.id, new Set(arr));
    }
  }

  async maybePearl(rec, sender, message) {
    const points = this.points();
    if (!points.length) return;
    const trimmed = String(message || '').trim();
    let point = null;
    // The trigger is exactly /tell <bot> <point name>. Requiring an exact point
    // name also prevents bot-to-bot reply messages from re-triggering each other.
    const ordered = [...points].sort((a, b) => b.name.length - a.name.length);
    point = ordered.find((p) => p.name && trimmed.toLowerCase() === p.name.toLowerCase()) || null;
    if (!point) {
      const named = /^(?:珍珠点|拉珍珠|拉杆)\s+(.+)$/.exec(trimmed);
      if (named) point = ordered.find((p) => p.name && p.name.toLowerCase() === named[1].trim().toLowerCase()) || null;
    }
    if (!point) return;
    const triggerKey = `${rec.id}|${sender}`;
    const last = this.lastPearlTrigger.get(triggerKey) || 0;
    if (Date.now() - last < 4000) return;
    this.lastPearlTrigger.set(triggerKey, Date.now());
    const pos = rec.position || rec.stateData?.position || null;
    const px = fin(pos?.x); const pz = fin(pos?.z);
    if (px === null || pz === null) return;
    const d = Math.hypot(point.x - px, point.z - pz);
    if (d > 100) {
      await this.safeTell(rec, sender, `${point.name}距离超过100格，无法前往`);
      return;
    }
    await this.startPearl(rec, point, sender);
  }

  async attack(rec, entity) {
    try {
      await this.manager.callTool(rec, 'mcc_look_at', { x: entity.x, y: entity.y + 1.4, z: entity.z }, { timeoutMs: 5000 });
      await this.manager.callTool(rec, 'mcc_entity_attack', { entityId: entity.id }, { timeoutMs: 5000 });
    } catch (err) {
      this.logger?.debug?.(`defence attack failed for ${rec.id}: ${truncate(err?.message || String(err), 160)}`);
    }
  }

  async pollDefense(rec, now) {
    if (now - (this.lastDefense.get(rec.id) || 0) < 700) return;
    this.lastDefense.set(rec.id, now);
    const running = this.runner.jobs.runningFor(rec.id);
    if (running && ['combat', 'pearl_go', 'travel'].includes(running.name)) return;
    let entities = [];
    try {
      const res = await this.manager.callTool(rec, 'mcc_entities_list', { maxCount: 40, radius: 32 }, { timeoutMs: 7000 });
      entities = Array.isArray(res?.data?.entities) ? res.data.entities : [];
    } catch {
      return;
    }
    const threats = rec.stateData?.threats && typeof rec.stateData.threats === 'object' ? rec.stateData.threats : {};
    const nowMs = Date.now();
    let playerTarget = null;
    let hostileTarget = null;
    for (const e of entities) {
      if (!e || e.id === undefined || e.id === null) continue;
      const type = normType(e.type || e.typeLabel);
      if (type === 'player') {
        const name = String(e.name || e.username || '');
        const t = threats[name];
        if (!t) continue;
        const until = Number(t.retaliateUntil) || 0;
        const hits = Number(t.hits) || 0;
        if (hits >= 3 && until > nowMs && e.distance !== null && e.distance <= 6) {
          if (!playerTarget || e.distance < playerTarget.distance) playerTarget = e;
        }
        continue;
      }
      if (isHostileType(type) && e.distance !== null && e.distance <= 8) {
        if (!hostileTarget || e.distance < hostileTarget.distance) hostileTarget = e;
      }
    }
    const target = playerTarget || hostileTarget;
    if (target) await this.attack(rec, target);
  }

  async pollAutoTotem(rec, now) {
    if (now - (this.lastTotem.get(rec.id) || 0) < 1500) return;
    this.lastTotem.set(rec.id, now);
    const running = this.runner.jobs.runningFor(rec.id);
    if (running && (running.name === 'pearl_go' || String(running.name || '').startsWith('storage_'))) return;
    let snap;
    try {
      const res = await this.manager.callTool(rec, 'mcc_inventory_snapshot', { inventoryId: 0 }, { timeoutMs: 8000 });
      snap = res?.data || {};
    } catch {
      return;
    }
    const slots = Array.isArray(snap.slots) ? snap.slots : [];
    const isTotem = (s) => s && /totem/i.test(String(s.type || ''));
    const offhand = slots.find((s) => Number(s.slot) === 45);
    if (isTotem(offhand)) return;
    const hotbarTotem = slots.find((s) => Number(s.slot) >= 36 && Number(s.slot) <= 44 && isTotem(s));
    const mainTotem = slots.find((s) => Number(s.slot) >= 9 && Number(s.slot) <= 35 && isTotem(s));
    if (!hotbarTotem && !mainTotem) return;

    // Do not touch inventory while a container window is open.
    try {
      const inv = await this.manager.callTool(rec, 'mcc_inventories_list', {}, { timeoutMs: 6000 });
      const list = Array.isArray(inv?.data?.inventories) ? inv.data.inventories : [];
      if (list.some((i) => Number(i.id) > 0)) return;
    } catch {
      return;
    }

    let currentSlot = 1;
    try {
      const ps = await this.manager.callTool(rec, 'mcc_player_state', {}, { timeoutMs: 6000 });
      const cs = Number(ps?.data?.currentSlot);
      if (Number.isFinite(cs) && cs >= 1 && cs <= 9) currentSlot = cs;
    } catch { /* default */ }

    try {
      let targetSlot;
      if (hotbarTotem) {
        targetSlot = Number(hotbarTotem.slot) - 35; // 1-9
      } else {
        const occupied = new Set(slots.filter((s) => s && s.type && !/^air$/i.test(String(s.type)) && Number(s.slot) >= 36 && Number(s.slot) <= 44).map((s) => Number(s.slot)));
        let empty = null;
        for (let s = 36; s <= 44; s++) if (!occupied.has(s)) { empty = s; break; }
        targetSlot = empty !== null ? empty - 35 : currentSlot;
        const targetInvSlot = 36 + targetSlot - 1;
        const click = (slotId) => this.manager.callTool(rec, 'mcc_inventory_window_action', { inventoryId: 0, slotId, actionType: 'LeftClick' }, { timeoutMs: 8000 });
        await click(Number(mainTotem.slot));
        await click(targetInvSlot);
        await click(Number(mainTotem.slot));
        await sleep(300);
      }
      await this.manager.callTool(rec, 'mcc_change_hotbar_slot', { slot: targetSlot }, { timeoutMs: 6000 });
      await this.manager.callTool(rec, 'mcc_swap_offhand', {}, { timeoutMs: 6000 });
      await sleep(250);
      if (currentSlot !== targetSlot) {
        await this.manager.callTool(rec, 'mcc_change_hotbar_slot', { slot: currentSlot }, { timeoutMs: 6000 });
      }
      this.logger?.info?.(`auto_totem: ${rec.id} equipped a totem in the offhand`);
    } catch (err) {
      this.logger?.debug?.(`auto_totem failed for ${rec.id}: ${truncate(err?.message || String(err), 160)}`);
    }
  }

  async tick() {
    if (this.tickBusy) return;
    this.tickBusy = true;
    try {
      const now = Date.now();
      for (const rec of this.manager.records.values()) {
        if (rec.phase !== 'main' || !rec.child || rec.child.exitCode !== null) continue;
        await this.pollChat(rec, now);
        await this.pollDefense(rec, now);
        await this.pollAutoTotem(rec, now);
      }
    } finally {
      this.tickBusy = false;
    }
  }
}
