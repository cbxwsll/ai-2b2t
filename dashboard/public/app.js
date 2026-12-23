/* ai-2b2t local dashboard: read-only status + canvas map. */
const $ = (id) => document.getElementById(id);
const canvas = $('map');
const ctx = canvas.getContext('2d');

const XAERO_COLORS = ['#ffffff', '#ff9d3b', '#ffd83d', '#b8ff5c', '#50ff6d', '#3dd6ff', '#3d7bff', '#b04bff', '#ff5ce1', '#ff5c5c', '#ffb3b3', '#c9c9c9', '#7a5c3a', '#c7a17a', '#9a5cff', '#e8e8e8'];
const DIM_LABEL = { 'minecraft:overworld': '主世界', 'minecraft:the_nether': '下界', 'minecraft:the_end': '末地' };
const STEP_CANDIDATES = [1, 2, 5, 10, 20, 50, 100, 200, 500, 1000, 2000, 5000, 10000, 20000, 50000, 100000, 200000, 500000, 1000000];

const state = {
  snapshot: null,
  accountId: new URLSearchParams(location.search).get('account') || '',
  es: null,
  trail: [],
  trailKey: '',
  view: { cx: 0, cz: 0, scale: 4 },
  follow: true,
  dimension: 'minecraft:overworld',
  selectedWaypoint: null,
  drag: null,
  showBase: true,
  showWaypoints: true,
  showPlayers: true,
  canvasW: 0,
  canvasH: 0,
  didInitialFit: false,
};

function el(tag, cls, text) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}
function clear(node) { while (node.firstChild) node.removeChild(node.firstChild); }
function fmt(n, digits = 1) {
  const v = Number(n);
  if (!Number.isFinite(v)) return '—';
  return v.toFixed(digits);
}
function fmtCoord(p) {
  if (!p) return '—';
  return `${fmt(p.x, 1)}, ${fmt(p.y, 1)}, ${fmt(p.z, 1)}`;
}
function timeText(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? String(iso) : d.toLocaleTimeString();
}
function setConn(kind, text) {
  const dot = $('connDot');
  dot.className = `dot ${kind === 'ok' ? 'ok' : kind === 'err' ? 'err' : ''}`;
  $('connText').textContent = text;
}
function addKV(parent, rows) {
  const box = el('div', 'kv');
  for (const [k, v, cls] of rows) {
    box.appendChild(el('div', 'k', k));
    const val = el('div', `v ${cls || ''}`, v ?? '—');
    box.appendChild(val);
  }
  parent.appendChild(box);
}
function tag(text, kind = '') { return el('span', `tag ${kind}`, text); }
function emptyNote(parent, text) { parent.appendChild(el('div', 'empty-note', text)); }

function accountById(id) {
  return state.snapshot?.accounts?.find((a) => a.id === id) || null;
}
function currentObservation() {
  const obs = state.snapshot?.observation;
  return obs && typeof obs === 'object' && !obs.error ? obs : null;
}

function renderAccounts(snap) {
  const select = $('accountSelect');
  const ids = (snap.accounts || []).map((a) => a.id).join(',');
  if (select.dataset.ids !== ids) {
    select.dataset.ids = ids;
    clear(select);
    for (const acc of snap.accounts || []) {
      const opt = el('option', '', `${acc.name || acc.id} (${acc.id})`);
      opt.value = acc.id;
      select.appendChild(opt);
    }
  }
  const selected = snap.selectedAccountId || state.accountId || '';
  if (selected) {
    state.accountId = selected;
    if (select.value !== selected) select.value = selected;
  }
}

function renderAccount(snap) {
  const body = $('accountBody');
  clear(body);
  const obs = currentObservation();
  const acc = accountById(snap.selectedAccountId) || {};
  const rows = [];
  rows.push(['账号', `${acc.name || '—'} (${acc.id || '—'})`]);
  rows.push(['阶段', `${acc.phase || '—'}${acc.running ? '' : ' / 未运行'}${acc.server ? ` / ${acc.server}` : ''}`]);
  if (obs) {
    rows.push(['位置', fmtCoord(obs.position)]);
    rows.push(['维度', DIM_LABEL[obs.position?.dimension] || obs.position?.dimension || '—']);
    rows.push(['生命/饱食', `${obs.health ?? '—'} / ${obs.food ?? '—'}`]);
    rows.push(['MCP', obs.mcpAvailable ? '可用' : '不可用']);
    if (Array.isArray(obs.warnings) && obs.warnings.length) rows.push(['警告', obs.warnings.join('；')]);
    if (Array.isArray(obs.recentDamage) && obs.recentDamage.length) {
      rows.push(['最近伤害', `${obs.recentDamage.length} 条（${obs.recentDamage.map((d) => d.type || d.sourceTypeId || '?').join(', ')}）`]);
    }
    if (obs.threats && Object.keys(obs.threats).length) rows.push(['仇恨', Object.keys(obs.threats).join(', ')]);
  } else if (snap.observation?.error) {
    rows.push(['观察', snap.observation.error]);
  } else {
    rows.push(['观察', '没有运行中的账号，或正在等待数据']);
  }
  addKV(body, rows);
  const activeJobs = (snap.jobs || []).filter((j) => j.status === 'pending' || j.status === 'running');
  const tagRow = el('div');
  if (snap.runner?.online) tagRow.appendChild(tag('runner 在线', 'ok'));
  else tagRow.appendChild(tag('runner 离线', 'err'));
  if (activeJobs.length) tagRow.appendChild(tag(`活动 job ${activeJobs.length}`, 'warn'));
  for (const acc2 of snap.accounts || []) {
    tagRow.appendChild(tag(`${acc2.id}: ${acc2.phase || '—'}`, acc2.running ? 'ok' : ''));
  }
  body.appendChild(el('div', '', ''));
  body.appendChild(tagRow);
}

function renderPlan(snap) {
  const body = $('planBody');
  clear(body);
  const plan = snap.plan || {};
  if (!plan.goal && !plan.steps?.length) { emptyNote(body, '云端暂无计划'); return; }
  addKV(body, [
    ['目标', plan.goal || '—'],
    ['当前', plan.currentStepId || '—'],
    ['下一步', plan.nextStep || '—'],
  ]);
  if (Array.isArray(plan.steps) && plan.steps.length) {
    const ul = el('ul', 'steps');
    for (const step of plan.steps) {
      const li = el('li');
      const status = String(step.status || 'pending');
      li.appendChild(el('span', `st ${status}`, status));
      li.appendChild(el('span', '', `${step.id || ''} ${step.title || ''}`));
      ul.appendChild(li);
    }
    body.appendChild(ul);
  }
  const activeJobs = (snap.jobs || []).filter((j) => j.status === 'pending' || j.status === 'running');
  if (activeJobs.length) {
    body.appendChild(el('div', 'muted', `活动 job: ${activeJobs.map((j) => `${j.method}${j.status === 'pending' ? '（等待）' : ''}`).join('、')}`));
  }
}

function renderInventory(snap) {
  const body = $('inventoryBody');
  clear(body);
  const obs = currentObservation();
  const inv = obs?.inventory;
  if (!inv) { emptyNote(body, '—'); return; }
  const summary = Array.isArray(inv.summary) ? inv.summary : [];
  if (!summary.length) { emptyNote(body, '背包为空'); return; }
  for (const item of summary) {
    const row = el('div', 'item-row');
    row.appendChild(el('span', '', item.item));
    row.appendChild(el('span', 'muted', `×${item.count}`));
    body.appendChild(row);
  }
  if (Array.isArray(inv.hotbar) && inv.hotbar.length) {
    body.appendChild(el('div', 'muted', `快捷栏: ${inv.hotbar.map((h) => `${h.slot}:${h.item}×${h.count}`).join(' ')}`));
  }
  if (inv.offhand) body.appendChild(el('div', 'muted', `副手: ${inv.offhand}`));
}

function renderPlayers(snap) {
  const body = $('playersBody');
  clear(body);
  const obs = currentObservation();
  if (!obs) { emptyNote(body, '—'); return; }
  const players = Array.isArray(obs.nearbyPlayers) ? obs.nearbyPlayers : [];
  const entities = Array.isArray(obs.entities) ? obs.entities : [];
  if (!players.length && !entities.length) { emptyNote(body, '附近没有玩家或实体'); return; }
  if (players.length) {
    body.appendChild(el('div', 'muted', '玩家'));
    for (const p of players) {
      const row = el('div', 'item-row');
      row.appendChild(el('span', '', p.name || '?'));
      row.appendChild(el('span', 'mono muted', p.distance === null || p.distance === undefined ? '距离未知' : `${fmt(p.distance, 1)} 格`));
      body.appendChild(row);
    }
  }
  if (entities.length) {
    body.appendChild(el('div', 'muted', '实体'));
    body.appendChild(el('div', '', entities.map((e) => `${e.type}×${e.count}`).join('  ')));
  }
}

function renderChat(snap) {
  const body = $('chatBody');
  clear(body);
  const obs = currentObservation();
  if (!obs) { emptyNote(body, '—'); return; }
  const lines = [];
  for (const pm of Array.isArray(obs.privateMessages) ? obs.privateMessages : []) {
    lines.push({ cls: 'chat-pm', who: `私信 ${pm.from || '?'}`, text: pm.message || '' });
  }
  for (const c of Array.isArray(obs.chat) ? obs.chat : []) {
    if (c.kind === 'system' && !c.sender) continue;
    const who = c.sender || c.kind || '';
    if (!who && !c.text) continue;
    lines.push({ cls: '', who, text: c.text || '' });
  }
  if (!lines.length) { emptyNote(body, '没有聊天记录'); return; }
  for (const line of lines.slice(-14)) {
    const row = el('div', `chat-line ${line.cls}`);
    row.appendChild(el('span', 'chat-who', line.who));
    row.appendChild(document.createTextNode(`: ${line.text}`));
    body.appendChild(row);
  }
}

function renderWaypoints(snap) {
  const body = $('waypointsBody');
  clear(body);
  const list = Array.isArray(snap.memory?.waypoints) ? snap.memory.waypoints : [];
  if (!list.length) { emptyNote(body, 'memory.waypoints 为空'); return; }
  const sorted = [...list].sort((a, b) => String(a.name).localeCompare(String(b.name), 'zh'));
  for (const w of sorted) {
    const row = el('div', `waypoint-item ${state.selectedWaypoint === w.name ? 'active' : ''}`);
    const dot = el('span', 'waypoint-dot');
    dot.style.background = XAERO_COLORS[Math.abs(Number(w.color) || 0) % XAERO_COLORS.length] || '#6ee7b7';
    row.appendChild(dot);
    row.appendChild(el('span', '', w.name || w.originalName || '?'));
    row.appendChild(el('span', 'waypoint-coord mono', `${DIM_LABEL[w.dimension] || w.dimension || '?'} ${fmt(w.x, 0)},${fmt(w.y, 0)},${fmt(w.z, 0)}`));
    row.title = `${w.name || ''}\n${w.dimension || ''}\n${w.x}, ${w.y}, ${w.z}`;
    row.addEventListener('click', () => {
      state.selectedWaypoint = w.name;
      state.dimension = w.dimension || 'minecraft:overworld';
      state.follow = false;
      state.view.cx = Number(w.x) || 0;
      state.view.cz = Number(w.z) || 0;
      state.view.scale = Math.max(state.view.scale, 4);
      $('dimensionSelect').value = state.dimension;
      renderWaypoints(state.snapshot);
      drawMap();
    });
    body.appendChild(row);
  }
}

function onSnapshot(snap) {
  state.snapshot = snap;
  $('updated').textContent = `更新 ${timeText(snap.fetchedAt || snap.serverTime)}`;
  renderAccounts(snap);
  renderAccount(snap);
  renderPlan(snap);
  renderInventory(snap);
  renderPlayers(snap);
  renderChat(snap);
  renderWaypoints(snap);
  updateMapFromSnapshot(snap);
}

function connect() {
  if (state.es) { state.es.close(); state.es = null; }
  const q = state.accountId ? `?account=${encodeURIComponent(state.accountId)}` : '';
  const es = new EventSource(`/api/stream${q}`);
  state.es = es;
  setConn('', '连接中…');
  es.addEventListener('snapshot', (ev) => {
    try { onSnapshot(JSON.parse(ev.data)); setConn('ok', '实时'); } catch (err) { setConn('err', `数据解析失败: ${err.message}`); }
  });
  es.addEventListener('hub-error', (ev) => {
    let msg = 'hub 读取失败';
    try { msg = JSON.parse(ev.data)?.message || msg; } catch { /* ignore */ }
    setConn('err', msg);
  });
  es.onerror = () => { setConn('err', '连接中断，重试中…'); };
}

/* ------------------------------------------------------------------ map */

function updateMapFromSnapshot(snap) {
  const obs = currentObservation();
  const pos = obs?.position;
  const accId = snap.selectedAccountId || '';
  const posDim = pos?.dimension || null;
  if (pos && (state.follow || state.dimension !== posDim)) {
    if (state.follow) {
      state.dimension = posDim;
      if ($('dimensionSelect').value !== state.dimension) $('dimensionSelect').value = state.dimension;
    }
  }
  const key = `${accId}|${state.dimension}`;
  if (state.trailKey !== key) {
    state.trailKey = key;
    state.trail = [];
    if (state.follow && pos) state.view.scale = 4;
  }
  if (pos && posDim === state.dimension) {
    const last = state.trail[state.trail.length - 1];
    if (!last) state.trail.push([Number(pos.x), Number(pos.z)]);
    else {
      const dx = Number(pos.x) - last[0]; const dz = Number(pos.z) - last[1];
      const d = Math.hypot(dx, dz);
      if (d > 80) state.trail = [[Number(pos.x), Number(pos.z)]];
      else if (d > 0.75) state.trail.push([Number(pos.x), Number(pos.z)]);
    }
    if (state.trail.length > 400) state.trail.splice(0, state.trail.length - 400);
    if (state.follow) { state.view.cx = Number(pos.x); state.view.cz = Number(pos.z); }
  } else if (state.follow) {
    // No bot position: center on the first thing in the selected dimension.
    const w = (snap.memory?.waypoints || []).find((x) => (x.dimension || 'minecraft:overworld') === state.dimension);
    if (w && !state.didInitialFit) { state.view.cx = Number(w.x) || 0; state.view.cz = Number(w.z) || 0; }
  }
  if (!state.didInitialFit) {
    state.didInitialFit = true;
    if (!pos) fitAll();
  }
  drawMap();
}

function colorFor(colorId) {
  const i = Math.abs(Number(colorId) || 0) % XAERO_COLORS.length;
  return XAERO_COLORS[i] || '#6ee7b7';
}

function drawMap() {
  const rect = canvas.getBoundingClientRect();
  const W = Math.max(1, Math.floor(rect.width));
  const H = Math.max(1, Math.floor(rect.height));
  const dpr = window.devicePixelRatio || 1;
  if (canvas.width !== Math.floor(W * dpr) || canvas.height !== Math.floor(H * dpr)) {
    canvas.width = Math.floor(W * dpr);
    canvas.height = Math.floor(H * dpr);
  }
  state.canvasW = W; state.canvasH = H;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, W, H);
  ctx.fillStyle = '#0b1020';
  ctx.fillRect(0, 0, W, H);

  const snap = state.snapshot;
  if (!snap) return;
  const obs = currentObservation();
  const pos = obs?.position && obs.position.dimension === state.dimension ? obs.position : null;
  const toX = (x) => W / 2 + (Number(x) - state.view.cx) * state.view.scale;
  const toY = (z) => H / 2 + (Number(z) - state.view.cz) * state.view.scale;
  const scale = state.view.scale;

  // grid
  const step = STEP_CANDIDATES.find((s) => s * scale >= 64) || 1000000;
  const x0 = state.view.cx - W / 2 / scale;
  const x1 = state.view.cx + W / 2 / scale;
  const z0 = state.view.cz - H / 2 / scale;
  const z1 = state.view.cz + H / 2 / scale;
  ctx.lineWidth = 1;
  ctx.font = '11px ui-monospace, Consolas, monospace';
  ctx.fillStyle = '#52637f';
  ctx.strokeStyle = '#18233a';
  ctx.textBaseline = 'top';
  for (let x = Math.floor(x0 / step) * step; x <= x1; x += step) {
    const px = toX(x);
    ctx.beginPath(); ctx.moveTo(px, 0); ctx.lineTo(px, H); ctx.stroke();
    ctx.fillText(String(Math.round(x)), px + 3, 3);
  }
  for (let z = Math.floor(z0 / step) * step; z <= z1; z += step) {
    const py = toY(z);
    ctx.beginPath(); ctx.moveTo(0, py); ctx.lineTo(W, py); ctx.stroke();
    ctx.fillText(String(Math.round(z)), 3, py + 2);
  }

  // base regions
  if (state.showBase) {
    for (const r of snap.memory?.base?.regions || []) {
      if (r.dimension && r.dimension !== state.dimension) continue;
      const rx = toX(r.minX); const ry = toY(r.minZ);
      const rw = (Number(r.maxX) - Number(r.minX)) * scale;
      const rh = (Number(r.maxZ) - Number(r.minZ)) * scale;
      if (rx + rw < 0 || ry + rh < 0 || rx > W || ry > H) continue;
      ctx.fillStyle = 'rgba(96, 165, 250, 0.10)';
      ctx.strokeStyle = 'rgba(96, 165, 250, 0.65)';
      ctx.lineWidth = 1;
      ctx.fillRect(rx, ry, rw, rh);
      ctx.strokeRect(rx, ry, rw, rh);
      if (r.name) {
        ctx.fillStyle = 'rgba(147, 197, 253, 0.85)';
        ctx.font = '11px "Segoe UI", sans-serif';
        ctx.fillText(r.name, rx + 4, ry + 4);
      }
    }
  }

  // storage chests
  for (const c of snap.memory?.storage?.chests || []) {
    if (c.dimension && c.dimension !== state.dimension) continue;
    const px = toX(c.x); const py = toY(c.z);
    if (px < -20 || py < -20 || px > W + 20 || py > H + 20) continue;
    ctx.fillStyle = '#f59e0b';
    ctx.fillRect(px - 4, py - 4, 8, 8);
    ctx.strokeStyle = '#7c4a03';
    ctx.strokeRect(px - 4, py - 4, 8, 8);
    if (c.name) {
      ctx.fillStyle = '#fbbf24';
      ctx.font = '11px "Segoe UI", sans-serif';
      ctx.fillText(c.name, px + 7, py - 6);
    }
  }

  // waypoints
  if (state.showWaypoints) {
    const waypoints = (snap.memory?.waypoints || []).filter((w) => (w.dimension || 'minecraft:overworld') === state.dimension);
    for (const w of waypoints) {
      const px = toX(w.x); const py = toY(w.z);
      if (px < -40 || py < -30 || px > W + 40 || py > H + 30) continue;
      const selected = state.selectedWaypoint === w.name;
      const col = colorFor(w.color);
      ctx.beginPath();
      ctx.arc(px, py, selected ? 6 : 4.5, 0, Math.PI * 2);
      ctx.fillStyle = col;
      ctx.fill();
      if (selected) { ctx.strokeStyle = '#ffffff'; ctx.lineWidth = 1.5; ctx.stroke(); }
      ctx.font = '11px "Segoe UI", sans-serif';
      const label = w.name || w.originalName || '';
      const tw = ctx.measureText(label).width;
      ctx.fillStyle = 'rgba(8, 13, 27, 0.72)';
      ctx.fillRect(px + 7, py - 9, tw + 6, 15);
      ctx.fillStyle = selected ? '#ffffff' : '#cfe0ff';
      ctx.fillText(label, px + 10, py - 8);
    }
  }

  // nearby players
  if (state.showPlayers) {
    for (const p of obs?.nearbyPlayers || []) {
      if (!Number.isFinite(Number(p.x)) || !Number.isFinite(Number(p.z))) continue;
      if (p.dimension && p.dimension !== state.dimension) continue;
      const px = toX(p.x); const py = toY(p.z);
      if (px < -30 || py < -30 || px > W + 30 || py > H + 30) continue;
      ctx.beginPath();
      ctx.arc(px, py, 5, 0, Math.PI * 2);
      ctx.fillStyle = '#fb7185';
      ctx.fill();
      ctx.strokeStyle = '#3b0b16';
      ctx.lineWidth = 1;
      ctx.stroke();
      ctx.font = '11px "Segoe UI", sans-serif';
      ctx.fillStyle = '#fecdd3';
      ctx.fillText(p.name || '?', px + 8, py - 6);
    }
  }

  // trail
  if (state.trail.length > 1) {
    ctx.beginPath();
    state.trail.forEach(([x, z], i) => {
      const px = toX(x); const py = toY(z);
      if (i === 0) ctx.moveTo(px, py); else ctx.lineTo(px, py);
    });
    ctx.strokeStyle = 'rgba(245, 158, 11, 0.85)';
    ctx.lineWidth = 2;
    ctx.stroke();
  }

  // bot
  if (pos) {
    const px = toX(pos.x); const py = toY(pos.z);
    ctx.beginPath(); ctx.arc(px, py, 9, 0, Math.PI * 2);
    ctx.fillStyle = 'rgba(110, 231, 183, 0.16)';
    ctx.fill();
    ctx.beginPath(); ctx.arc(px, py, 5, 0, Math.PI * 2);
    ctx.fillStyle = '#6ee7b7';
    ctx.fill();
    ctx.strokeStyle = '#052e24';
    ctx.lineWidth = 1.5;
    ctx.stroke();
    ctx.font = 'bold 12px "Segoe UI", sans-serif';
    ctx.fillStyle = '#a7f3d0';
    ctx.fillText('机器人', px + 11, py - 7);
  }

  // HUD
  ctx.font = '11px ui-monospace, Consolas, monospace';
  ctx.fillStyle = '#6b7f9f';
  ctx.textBaseline = 'bottom';
  ctx.fillText(`X ${Math.round(state.view.cx)}  Z ${Math.round(state.view.cz)}  ·  ${fmt(scale, 2)} px/格`, 8, H - 8);
  ctx.textBaseline = 'alphabetic';
}

function fitAll() {
  const snap = state.snapshot;
  if (!snap) return;
  const pts = [];
  const obs = currentObservation();
  if (obs?.position?.dimension === state.dimension) pts.push([Number(obs.position.x), Number(obs.position.z)]);
  for (const w of snap.memory?.waypoints || []) {
    if ((w.dimension || 'minecraft:overworld') === state.dimension) pts.push([Number(w.x), Number(w.z)]);
  }
  for (const r of snap.memory?.base?.regions || []) {
    if (r.dimension && r.dimension !== state.dimension) continue;
    pts.push([Number(r.minX), Number(r.minZ)], [Number(r.maxX), Number(r.maxZ)]);
  }
  if (!pts.length) {
    state.view.cx = 0; state.view.cz = 0; state.view.scale = 4;
    state.follow = false; drawMap(); return;
  }
  let minX = Math.min(...pts.map((p) => p[0])); let maxX = Math.max(...pts.map((p) => p[0]));
  let minZ = Math.min(...pts.map((p) => p[1])); let maxZ = Math.max(...pts.map((p) => p[1]));
  const spanX = Math.max(32, maxX - minX); const spanZ = Math.max(32, maxZ - minZ);
  const W = state.canvasW || canvas.clientWidth || 800; const H = state.canvasH || canvas.clientHeight || 600;
  const scale = Math.min(W / (spanX * 1.15), H / (spanZ * 1.15));
  state.view.scale = Math.max(0.0002, Math.min(200, scale));
  state.view.cx = (minX + maxX) / 2;
  state.view.cz = (minZ + maxZ) / 2;
  state.follow = false;
  drawMap();
}

function centerBot() {
  const obs = currentObservation();
  const pos = obs?.position;
  if (!pos) return;
  state.dimension = pos.dimension || 'minecraft:overworld';
  $('dimensionSelect').value = state.dimension;
  state.view.cx = Number(pos.x); state.view.cz = Number(pos.z);
  state.view.scale = Math.max(3, Math.min(state.view.scale, 8));
  state.follow = true;
  state.didInitialFit = true;
  drawMap();
}

function zoomAt(px, py, factor) {
  const rect = canvas.getBoundingClientRect();
  const W = rect.width; const H = rect.height;
  const wx = state.view.cx + (px - W / 2) / state.view.scale;
  const wz = state.view.cz + (py - H / 2) / state.view.scale;
  const ns = Math.max(0.0002, Math.min(200, state.view.scale * factor));
  state.view.cx = wx - (px - W / 2) / ns;
  state.view.cz = wz - (py - H / 2) / ns;
  state.view.scale = ns;
  state.follow = false;
  drawMap();
}

canvas.addEventListener('wheel', (ev) => {
  ev.preventDefault();
  const rect = canvas.getBoundingClientRect();
  zoomAt(ev.clientX - rect.left, ev.clientY - rect.top, ev.deltaY < 0 ? 1.15 : 1 / 1.15);
}, { passive: false });

canvas.addEventListener('mousedown', (ev) => {
  const rect = canvas.getBoundingClientRect();
  state.drag = { x: ev.clientX, y: ev.clientY, cx: state.view.cx, cz: state.view.cz };
  canvas.classList.add('dragging');
});
window.addEventListener('mousemove', (ev) => {
  const rect = canvas.getBoundingClientRect();
  if (state.drag) {
    const dx = ev.clientX - state.drag.x; const dy = ev.clientY - state.drag.y;
    if (Math.abs(dx) + Math.abs(dy) > 3) {
      state.follow = false;
      state.view.cx = state.drag.cx - dx / state.view.scale;
      state.view.cz = state.drag.cz - dy / state.view.scale;
      drawMap();
    }
    return;
  }
  if (ev.clientX >= rect.left && ev.clientX <= rect.right && ev.clientY >= rect.top && ev.clientY <= rect.bottom) {
    const px = ev.clientX - rect.left; const py = ev.clientY - rect.top;
    const wx = state.view.cx + (px - rect.width / 2) / state.view.scale;
    const wz = state.view.cz + (py - rect.height / 2) / state.view.scale;
    $('cursorCoords').textContent = `光标 ${Math.round(wx)}, ${Math.round(wz)}`;
  }
});
window.addEventListener('mouseup', () => {
  state.drag = null;
  canvas.classList.remove('dragging');
});

$('accountSelect').addEventListener('change', (ev) => {
  state.accountId = ev.target.value || '';
  state.trail = []; state.trailKey = ''; state.selectedWaypoint = null; state.follow = true;
  const u = new URL(location.href);
  if (state.accountId) u.searchParams.set('account', state.accountId); else u.searchParams.delete('account');
  history.replaceState(null, '', u.toString());
  connect();
});
$('dimensionSelect').addEventListener('change', (ev) => {
  state.dimension = ev.target.value;
  state.follow = false;
  state.trailKey = ''; state.trail = [];
  $('showBase').checked = state.showBase;
  drawMap();
});
$('centerBot').addEventListener('click', centerBot);
$('fitAll').addEventListener('click', fitAll);
$('zoomIn').addEventListener('click', () => {
  const rect = canvas.getBoundingClientRect();
  zoomAt(rect.width / 2, rect.height / 2, 1.25);
});
$('zoomOut').addEventListener('click', () => {
  const rect = canvas.getBoundingClientRect();
  zoomAt(rect.width / 2, rect.height / 2, 1 / 1.25);
});
$('showBase').addEventListener('change', (ev) => { state.showBase = ev.target.checked; drawMap(); });
$('showWaypoints').addEventListener('change', (ev) => { state.showWaypoints = ev.target.checked; drawMap(); });
$('showPlayers').addEventListener('change', (ev) => { state.showPlayers = ev.target.checked; drawMap(); });

new ResizeObserver(() => drawMap()).observe(canvas);
connect();
