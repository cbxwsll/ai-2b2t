#!/usr/bin/env node
// Import Xaero's Minimap landmarks for 2b2t.xin into ai-2b2t cloud memory.
//
// Usage:
//   node scripts/import-waypoints.mjs [--dry-run] [--force-base]
// Env:
//   XAERO_DIR  path to .../xaero/minimap/Multiplayer_2b2t.xin (required)
//
// Named landmarks are stored in memory.waypoints (unique names; duplicate
// names get a "（维度 x,y,z）" suffix). Base-like markers create initial
// memory.base regions (radius 160 overworld / 96 nether, y -64..256) and exits
// from portal/highway markers. Existing base.regions are preserved unless
// --force-base is passed. Deathpoints (gui.xaero_deathpoint*) are NOT imported.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = new Set(process.argv.slice(2));
const DRY = args.has('--dry-run');
const FORCE_BASE = args.has('--force-base');
const XAERO_DIR = process.env.XAERO_DIR || '';
if (!XAERO_DIR) { console.error('Set XAERO_DIR to your Xaero minimap server folder (e.g. .../xaero/minimap/Multiplayer_2b2t.xin)'); process.exit(1); }
const DIM_LABEL = {
  'dim%0': ['minecraft:overworld', '主世界'],
  'dim%-1': ['minecraft:the_nether', '下界'],
  'dim%1': ['minecraft:the_end', '末地'],
};

const secretsPath = path.join(ROOT, '.secrets', 'hub.json');
const secrets = JSON.parse(fs.readFileSync(secretsPath, 'utf8'));
const hubUrl = (secrets.hub?.publicUrl || 'http://127.0.0.1:8791').replace(/\/+$/, '');
const token = secrets.hub?.agentToken;
if (!token) throw new Error('hub.agentToken missing in .secrets/hub.json');

const raw = [];
let deathpoints = 0;
for (const dimDir of fs.readdirSync(XAERO_DIR)) {
  const dimPath = path.join(XAERO_DIR, dimDir);
  if (!fs.statSync(dimPath).isDirectory()) continue;
  const [dimension, dimLabel] = DIM_LABEL[dimDir] || [dimDir, dimDir];
  for (const file of fs.readdirSync(dimPath)) {
    if (!file.endsWith('.txt')) continue;
    const lines = fs.readFileSync(path.join(dimPath, file), 'utf8').split(/\r?\n/);
    for (const line of lines) {
      if (!line.startsWith('waypoint:')) continue;
      const p = line.split(':');
      if (p.length < 14) continue;
      const [, name, initials, x, y, z, color, disabled, type, set, rotate, tpYaw, visibility, destination] = p;
      if (name.startsWith('gui.xaero_')) {
        if (name.includes('deathpoint')) deathpoints += 1;
        continue;
      }
      raw.push({
        originalName: name,
        name,
        initials,
        x: Math.round(Number(x)),
        y: Math.round(Number(y)),
        z: Math.round(Number(z)),
        color: Number(color) || 0,
        disabled: String(disabled).toLowerCase() === 'true',
        type: Number(type) || 0,
        dimension,
        dimLabel,
        set,
        rotateOnTp: String(rotate).toLowerCase() === 'true',
        tpYaw: Number(tpYaw) || 0,
        visibility: Number(visibility) || 0,
        destination: String(destination).toLowerCase() === 'true',
        source: `Multiplayer_2b2t.xin/${file}`,
      });
    }
  }
}

const counts = new Map();
for (const w of raw) counts.set(w.originalName, (counts.get(w.originalName) || 0) + 1);
const seenNames = new Set();
const waypoints = [];
for (const w of raw) {
  let name = w.originalName;
  if ((counts.get(w.originalName) || 0) > 1) name = `${w.originalName}（${w.dimLabel} ${w.x},${w.y},${w.z}）`;
  let unique = name;
  let n = 2;
  while (seenNames.has(unique)) unique = `${name}#${n++}`;
  seenNames.add(unique);
  waypoints.push({ ...w, name: unique });
}

const baseMarkers = waypoints.filter((w) => /基地|家|home|base/i.test(w.originalName));
const exits = waypoints
  .filter((w) => /传送门|下道|高速|入口|出口|portal/i.test(w.originalName))
  .map((w) => ({ name: w.name, originalName: w.originalName, x: w.x, y: w.y, z: w.z, dimension: w.dimension }));

const regions = [];
for (const m of baseMarkers) {
  const radius = m.dimension === 'minecraft:the_nether' ? 96 : 160;
  regions.push({
    name: `${m.name} 初始保护范围`,
    minX: m.x - radius,
    maxX: m.x + radius,
    minY: -64,
    maxY: 256,
    minZ: m.z - radius,
    maxZ: m.z + radius,
    dimension: m.dimension,
    note: 'auto-generated from the Xaero base marker; adjust memory.base.regions if the real base is larger/smaller',
  });
}

const preview = {
  case: 'xaero-landmarks',
  waypoints: waypoints.map((w) => ({ name: w.name, originalName: w.originalName, x: w.x, y: w.y, z: w.z, dimension: w.dimension, color: w.color })),
  base: { name: '基地（自动识别地标）', markers: baseMarkers, regions, exits, lights: [], containers: [] },
  stats: { named: waypoints.length, duplicatesRenamed: waypoints.filter((w) => w.name !== w.originalName).length, baseMarkers: baseMarkers.length, exits: exits.length, regions: regions.length, deathpointsExcluded: deathpoints },
};
fs.mkdirSync(path.join(ROOT, 'config'), { recursive: true });
fs.writeFileSync(path.join(ROOT, 'config', 'waypoints.json'), JSON.stringify(preview, null, 2), 'utf8');
console.log(JSON.stringify(preview.stats));
if (DRY) {
  console.log('dry run; not written to cloud');
  process.exit(0);
}

async function getMemory() {
  const r = await fetch(`${hubUrl}/api/memory`, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(15000) });
  const j = await r.json();
  if (!j.ok) throw new Error(`GET memory failed: ${JSON.stringify(j.error || j)}`);
  return j.memory || {};
}
let memory;
try { memory = await getMemory(); } catch (e) { throw new Error(`cannot read hub memory: ${e.message}`); }
const keepExistingBase = !FORCE_BASE && memory.base && Array.isArray(memory.base.regions) && memory.base.regions.length > 0;
const set = { waypoints: preview.waypoints };
// Also store the enriched objects (name/originalName/initials/color/type/dimension).
set.waypoints = waypoints.map((w) => ({
  name: w.name,
  originalName: w.originalName,
  x: w.x, y: w.y, z: w.z,
  dimension: w.dimension,
  color: w.color,
  initials: w.initials,
  disabled: w.disabled,
  type: w.type,
}));
if (!keepExistingBase) set.base = preview.base;
const r = await fetch(`${hubUrl}/api/memory`, {
  method: 'POST',
  headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
  body: JSON.stringify({ set, updatedBy: 'xaero-import' }),
  signal: AbortSignal.timeout(20000),
});
const j = await r.json();
if (!j.ok) throw new Error(`POST memory failed: ${JSON.stringify(j.error || j)}`);
console.log(JSON.stringify({ ok: true, waypoints: set.waypoints.length, baseRegions: keepExistingBase ? 'kept-existing' : preview.base.regions.length, exits: keepExistingBase ? 'kept-existing' : exits.length }));
