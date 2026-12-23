/* ai-2b2t local dashboard: read-only status + bot-centric multi-view map. */
const $ = (id) => document.getElementById(id);
const XAERO_COLORS = ['#ffffff', '#ff9d3b', '#ffd83d', '#b8ff5c', '#50ff6d', '#3dd6ff', '#3d7bff', '#b04bff', '#ff5ce1', '#ff5c5c', '#ffb3b3', '#c9c9c9', '#7a5c3a', '#c7a17a', '#9a5cff', '#e8e8e8'];
const DIM_LABEL = { 'minecraft:overworld': '主世界', 'minecraft:the_nether': '下界', 'minecraft:the_end': '末地' };
const DIMENSIONS = ['minecraft:overworld', 'minecraft:the_nether', 'minecraft:the_end'];
const STEP_CANDIDATES = [1, 2, 5, 10, 20, 50, 100, 200, 500, 1000, 2000, 5000, 10000, 20000, 50000, 100000, 200000, 500000, 1000000];
const MIN_SCALE = 0.005;
const MAX_SCALE = 256;
const DEFAULT_SCALE = 4;
const SCALE_SLIDER_STEPS = 1000;
const LAST_POS_KEY = 'ai2b2t.lastPositions.v1';

const state = {
  snapshot: null,
  accountId: new URLSearchParams(location.search).get('account') || '',
  es: null,
  views: new Map(),
  showBase: true,
  showWaypoints: true,
  showPlayers: true,
  selectedWaypoint: null,
  lastPositions: new Map(),
};

function loadLastPositions() {
  try {
    const raw = localStorage.getItem(LAST_POS_KEY);
    if (!raw) return;
    const obj = JSON.parse(raw);
    for (const [id, pos] of Object.entries(obj || {})) {
      if (pos && Number.isFinite(Number(pos.x)) && Number.isFinite(Number(pos.z))) state.lastPositions.set(id, pos);
    }
  } catch { /* localStorage unavailable */ }
}
function saveLastPositions() {
  try {
    localStorage.setItem(LAST_POS_KEY, JSON.stringify(Object.fromEntries(state.lastPositions)));
  } catch { /* localStorage unavailable */ }
}
function rememberPosition(accountId, pos) {
  if (!accountId || !pos) return;
  const saved = { x: Number(pos.x), y: Number(pos.y), z: Number(pos.z), dimension: pos.dimension || 'minecraft:overworld' };
  const prev = state.lastPositions.get(accountId);
  if (!prev || prev.x !== saved.x || prev.y !== saved.y || prev.z !== saved.z || prev.dimension !== saved.dimension) {
    state.lastPositions.set(accountId, saved);
    saveLastPositions();
  }
}
function scaleToSlider(scale) {
  return Math.round(SCALE_SLIDER_STEPS * Math.log(scale / MIN_SCALE) / Math.log(MAX_SCALE / MIN_SCALE));
}
function sliderToScale(value) {
  return MIN_SCALE * Math.pow(MAX_SCALE / MIN_SCALE, Number(value) / SCALE_SLIDER_STEPS);
}
function formatScale(scale) {
  if (scale >= 10) return scale.toFixed(1);
  if (scale >= 1) return scale.toFixed(2);
  return scale.toFixed(3);
}
function viewPosition(view) {
  return view.obs?.position || view.lastPos || null;
}

function el(tag, cls, text) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}
function clear(node) { while (node.firstChild) node.removeChild(node.firstChild); }
function fmt(n, digits = 1) {
  const v = Number(n);
  return Number.isFinite(v) ? v.toFixed(digits) : '—';
}
function fmtCoord(p) {
  return p ? `${fmt(p.x, 1)}, ${fmt(p.y, 1)}, ${fmt(p.z, 1)}` : '—';
}
function timeText(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? String(iso) : d.toLocaleTimeString();
}
function setConn(kind, text) {
  $('connDot').className = `dot ${kind === 'ok' ? 'ok' : kind === 'err' ? 'err' : ''}`;
  $('connText').textContent = text;
}
function addKV(parent, rows) {
  const box = el('div', 'kv');
  for (const [k, v] of rows) {
    box.appendChild(el('div', 'k', k));
    box.appendChild(el('div', 'v', v ?? '—'));
  }
  parent.appendChild(box);
}
function tag(text, kind = '') { return el('span', `tag ${kind}`, text); }
function emptyNote(parent, text) { parent.appendChild(el('div', 'empty-note', text)); }
function accountById(id) { return state.snapshot?.accounts?.find((a) => a.id === id) || null; }
function currentObservation() {
  const obs = state.snapshot?.observation;
  return obs && typeof obs === 'object' && !obs.error ? obs : null;
}
function observationsByAccount() {
  const map = new Map();
  for (const item of state.snapshot?.observations || []) {
    if (item && item.accountId && item.observation && !item.observation.error) map.set(item.accountId, item.observation);
  }
  const sel = state.snapshot?.selectedAccountId;
  if (sel && !map.has(sel) && state.snapshot?.observation && !state.snapshot.observation.error) map.set(sel, state.snapshot.observation);
  return map;
}

/* ------------------------------------------------------------------ sidebar */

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
  const rows = [
    ['账号', `${acc.name || '—'} (${acc.id || '—'})`],
    ['阶段', `${acc.phase || '—'}${acc.running ? '' : ' / 未运行'}${acc.server ? ` / ${acc.server}` : ''}`],
  ];
  if (obs) {
    rows.push(['位置', fmtCoord(obs.position)]);
    rows.push(['维度', DIM_LABEL[obs.position?.dimension] || obs.position?.dimension || '—']);
    rows.push(['生命/饱食', `${obs.health ?? '—'} / ${obs.food ?? '—'}`]);
    rows.push(['MCP', obs.mcpAvailable ? '可用' : '不可用']);
    if (Array.isArray(obs.warnings) && obs.warnings.length) rows.push(['警告', obs.warnings.join('；')]);
    if (Array.isArray(obs.recentDamage) && obs.recentDamage.length) rows.push(['最近伤害', `${obs.recentDamage.length} 条`]);
    if (obs.threats && Object.keys(obs.threats).length) rows.push(['仇恨', Object.keys(obs.threats).join(', ')]);
  } else if (snap.observation?.error) rows.push(['观察', snap.observation.error]);
  else rows.push(['观察', '没有运行中的账号，或正在等待数据']);
  addKV(body, rows);
  const tagRow = el('div');
  tagRow.appendChild(tag(snap.runner?.online ? 'runner 在线' : 'runner 离线', snap.runner?.online ? 'ok' : 'err'));
  for (const a of snap.accounts || []) tagRow.appendChild(tag(`${a.id}: ${a.phase || '—'}`, a.running ? 'ok' : ''));
  body.appendChild(el('div', '', ''));
  body.appendChild(tagRow);
}

function renderPlan(snap) {
  const body = $('planBody');
  clear(body);
  const plan = snap.plan || {};
  if (!plan.goal && !plan.steps?.length) { emptyNote(body, '云端暂无计划'); return; }
  addKV(body, [['目标', plan.goal || '—'], ['当前', plan.currentStepId || '—'], ['下一步', plan.nextStep || '—']]);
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
  if (activeJobs.length) body.appendChild(el('div', 'muted', `活动 job: ${activeJobs.map((j) => j.method).join('、')}`));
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
  if (Array.isArray(inv.hotbar) && inv.hotbar.length) body.appendChild(el('div', 'muted', `快捷栏: ${inv.hotbar.map((h) => `${h.slot}:${h.item}×${h.count}`).join(' ')}`));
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
    lines.push({ cls: '', who: c.sender || c.kind || '', text: c.text || '' });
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
      const view = activeView();
      if (!view) return;
      view.selectedWaypoint = w.name;
      view.dimension = w.dimension || 'minecraft:overworld';
      view.follow = false;
      view.view.cx = Number(w.x) || 0;
      view.view.cz = Number(w.z) || 0;
      view.view.scale = Math.max(DEFAULT_SCALE, Math.min(MAX_SCALE, view.view.scale));
      syncViewControls(view);
      renderWaypoints(state.snapshot);
      drawView(view);
    });
    body.appendChild(row);
  }
}

/* ------------------------------------------------------------------ map views */

function createView(accountId) {
  const view = {
    accountId,
    account: null,
    obs: null,
    lastPos: null,
    view: { cx: 0, cz: 0, scale: DEFAULT_SCALE },
    follow: true,
    dimension: 'minecraft:overworld',
    trail: [],
    trailKey: '',
    selectedWaypoint: null,
    drag: null,
    pane: null,
    canvas: null,
    ctx: null,
    posEl: null,
    titleEl: null,
    dimSelect: null,
    followBtn: null,
    centerBtn: null,
    scaleRange: null,
    scaleLabel: null,
    cursorEl: null,
  };
  buildPane(view);
  state.views.set(accountId, view);
  return view;
}

function buildPane(view) {
  const pane = el('div', 'map-pane');
  pane.dataset.account = view.accountId;
  const head = el('div', 'map-pane-head');
  const title = el('span', 'map-pane-title', view.accountId);
  title.title = '点击切换侧栏账号';
  title.addEventListener('click', () => selectAccount(view.accountId));
  const pos = el('span', 'map-pane-pos mono', '无位置');
  const dim = el('select', 'pane-dim');
  for (const d of DIMENSIONS) {
    const opt = el('option', '', DIM_LABEL[d] || d);
    opt.value = d;
    dim.appendChild(opt);
  }
  dim.addEventListener('change', () => {
    view.dimension = dim.value;
    view.follow = false;
    view.trailKey = '';
    view.trail = [];
    syncViewControls(view);
    drawView(view);
  });
  const controls = el('div', 'map-pane-controls');
  const follow = el('button', 'pane-follow active', '跟随');
  follow.type = 'button';
  follow.addEventListener('click', () => {
    const pos = viewPosition(view);
    if (!pos) return;
    view.follow = true;
    view.dimension = pos.dimension || view.dimension;
    view.view.cx = Number(pos.x);
    view.view.cz = Number(pos.z);
    syncViewControls(view);
    drawView(view);
  });
  const center = el('button', '', '定位');
  center.type = 'button';
  center.addEventListener('click', () => {
    const pos = viewPosition(view);
    if (!pos) return;
    view.dimension = pos.dimension || view.dimension;
    view.follow = true;
    view.view.cx = Number(pos.x);
    view.view.cz = Number(pos.z);
    syncViewControls(view);
    drawView(view);
  });
  const zoomOut = el('button', '', '－');
  zoomOut.type = 'button';
  zoomOut.title = '缩小';
  zoomOut.addEventListener('click', () => zoomView(view, 1 / 1.25));
  const zoomIn = el('button', '', '＋');
  zoomIn.type = 'button';
  zoomIn.title = '放大';
  zoomIn.addEventListener('click', () => zoomView(view, 1.25));
  const range = el('input');
  range.type = 'range';
  range.min = '0';
  range.max = String(SCALE_SLIDER_STEPS);
  range.step = '1';
  range.value = String(scaleToSlider(DEFAULT_SCALE));
  range.title = '缩放（像素/格）';
  range.addEventListener('input', () => {
    view.view.scale = clampScale(sliderToScale(range.value));
    view.follow = false;
    syncViewControls(view);
    drawView(view);
  });
  const scaleLabel = el('span', 'pane-scale mono muted', `${formatScale(DEFAULT_SCALE)} px/格`);
  controls.append(follow, center, zoomOut, range, zoomIn, scaleLabel);
  head.append(title, pos, dim, controls);

  const wrap = el('div', 'canvas-wrap');
  const canvas = el('canvas');
  const legend = el('div', 'map-legend');
  legend.innerHTML = '<span><i class="swatch bot"></i>机器人</span><span><i class="swatch player"></i>玩家</span><span><i class="swatch waypoint"></i>地标</span><span><i class="swatch base"></i>基地</span><span><i class="swatch trail"></i>轨迹</span>';
  const cursor = el('div', 'map-cursor mono', '');
  wrap.append(canvas, legend, cursor);
  pane.append(head, wrap);
  $('mapViews').appendChild(pane);

  view.pane = pane;
  view.canvas = canvas;
  view.ctx = canvas.getContext('2d');
  view.posEl = pos;
  view.titleEl = title;
  view.dimSelect = dim;
  view.followBtn = follow;
  view.centerBtn = center;
  view.scaleRange = range;
  view.scaleLabel = scaleLabel;
  view.cursorEl = cursor;

  canvas.addEventListener('wheel', (ev) => {
    ev.preventDefault();
    const rect = canvas.getBoundingClientRect();
    zoomView(view, ev.deltaY < 0 ? 1.15 : 1 / 1.15, ev.clientX - rect.left, ev.clientY - rect.top);
  }, { passive: false });
  canvas.addEventListener('mousedown', (ev) => {
    view.drag = { x: ev.clientX, y: ev.clientY, cx: view.view.cx, cz: view.view.cz };
  });
  canvas.addEventListener('mousemove', (ev) => {
    const rect = canvas.getBoundingClientRect();
    if (view.drag) {
      const dx = ev.clientX - view.drag.x; const dy = ev.clientY - view.drag.y;
      if (Math.abs(dx) + Math.abs(dy) > 3) {
        view.follow = false;
        view.view.cx = view.drag.cx - dx / view.view.scale;
        view.view.cz = view.drag.cz - dy / view.view.scale;
        syncViewControls(view);
        drawView(view);
      }
      return;
    }
    const px = ev.clientX - rect.left; const py = ev.clientY - rect.top;
    const wx = view.view.cx + (px - rect.width / 2) / view.view.scale;
    const wz = view.view.cz + (py - rect.height / 2) / view.view.scale;
    view.cursorEl.textContent = `光标 ${Math.round(wx)}, ${Math.round(wz)}`;
  });
  canvas.addEventListener('mouseleave', () => { view.cursorEl.textContent = ''; });
  window.addEventListener('mouseup', () => { view.drag = null; });
  new ResizeObserver(() => drawView(view)).observe(canvas);
}

function clampScale(s) {
  return Math.max(MIN_SCALE, Math.min(MAX_SCALE, Number.isFinite(s) ? s : DEFAULT_SCALE));
}

function zoomView(view, factor, px = null, py = null) {
  const rect = view.canvas.getBoundingClientRect();
  const W = rect.width; const H = rect.height;
  const cx = px === null ? W / 2 : px;
  const cy = py === null ? H / 2 : py;
  const wx = view.view.cx + (cx - W / 2) / view.view.scale;
  const wz = view.view.cz + (cy - H / 2) / view.view.scale;
  const ns = clampScale(view.view.scale * factor);
  view.view.cx = wx - (cx - W / 2) / ns;
  view.view.cz = wz - (cy - H / 2) / ns;
  view.view.scale = ns;
  view.follow = false;
  syncViewControls(view);
  drawView(view);
}

function syncViewControls(view) {
  if (!view.pane) return;
  const currentPos = view.obs?.position || null;
  const pos = currentPos || view.lastPos || null;
  const acc = view.account || accountById(view.accountId) || {};
  view.titleEl.textContent = `${acc.name || view.accountId}${acc.role ? ` · ${acc.role}` : ''}`;
  view.posEl.textContent = currentPos
    ? `${fmtCoord(currentPos)} · ${DIM_LABEL[currentPos.dimension] || currentPos.dimension || ''}`
    : pos
      ? `上次 ${fmtCoord(pos)} · ${DIM_LABEL[pos.dimension] || pos.dimension || ''}`
      : (view.obs?.error ? '观察失败' : '无位置');
  if (view.dimSelect && view.dimSelect.value !== view.dimension) view.dimSelect.value = view.dimension;
  view.followBtn.classList.toggle('active', view.follow);
  view.followBtn.textContent = view.follow ? '跟随中' : '跟随';
  view.followBtn.disabled = !pos;
  view.followBtn.title = pos ? '回到机器人并跟随' : '机器人不在线，且没有上次位置';
  view.centerBtn.disabled = !pos;
  view.centerBtn.title = pos ? '定位到机器人' : '机器人不在线，且没有上次位置';
  view.scaleRange.value = String(scaleToSlider(view.view.scale));
  view.scaleLabel.textContent = `${formatScale(view.view.scale)} px/格`;
  view.pane.classList.toggle('active', state.snapshot?.selectedAccountId === view.accountId);
}

function syncMapViews(snap) {
  const obsMap = observationsByAccount();
  const running = (snap.accounts || []).filter((a) => a.running);
  const withPos = running.filter((a) => obsMap.get(a.id)?.position);
  let ids = withPos.map((a) => a.id);
  if (!ids.length) {
    const fallbackId = snap.selectedAccountId || snap.accounts?.[0]?.id;
    ids = fallbackId ? [fallbackId] : [];
  }
  ids = ids.slice(0, 2);
  for (const id of ids) {
    let view = state.views.get(id);
    if (!view) view = createView(id);
    view.account = accountById(id) || { id };
    view.obs = obsMap.get(id) || null;
    if (view.obs?.position) {
      rememberPosition(id, view.obs.position);
      view.lastPos = view.obs.position;
    } else {
      view.lastPos = view.lastPos || state.lastPositions.get(id) || null;
    }
    if (view.obs?.position) {
      const pos = view.obs.position;
      const dim = pos.dimension || 'minecraft:overworld';
      if (view.follow) {
        view.dimension = dim;
        view.view.cx = Number(pos.x);
        view.view.cz = Number(pos.z);
      }
      const trailKey = `${id}|${view.dimension}`;
      if (view.trailKey !== trailKey) {
        view.trailKey = trailKey;
        view.trail = [];
      }
      const last = view.trail[view.trail.length - 1];
      if (!last) view.trail.push([Number(pos.x), Number(pos.z)]);
      else {
        const d = Math.hypot(Number(pos.x) - last[0], Number(pos.z) - last[1]);
        if (d > 80) view.trail = [[Number(pos.x), Number(pos.z)]];
        else if (d > 0.75) view.trail.push([Number(pos.x), Number(pos.z)]);
      }
      if (view.trail.length > 400) view.trail.splice(0, view.trail.length - 400);
    } else {
      // Offline: keep the last known bot position usable for follow/center.
      if (view.lastPos && view.follow) {
        view.dimension = view.lastPos.dimension || view.dimension;
        view.view.cx = Number(view.lastPos.x);
        view.view.cz = Number(view.lastPos.z);
      } else if (view.view.cx === 0 && view.view.cz === 0) {
        // No bot position at all: center on the first waypoint in the current
        // dimension at the same close default zoom, not "fit the whole map".
        const w = (snap.memory?.waypoints || []).find((x) => (x.dimension || 'minecraft:overworld') === view.dimension);
        if (w) { view.view.cx = Number(w.x) || 0; view.view.cz = Number(w.z) || 0; }
      }
    }
    syncViewControls(view);
  }
  // Remove panes that no longer map to a running bot.
  for (const [id, view] of [...state.views.entries()]) {
    if (!ids.includes(id)) {
      view.pane?.remove();
      state.views.delete(id);
    }
  }
  const container = $('mapViews');
  container.classList.toggle('multi', ids.length > 1);
  for (const id of ids) {
    const view = state.views.get(id);
    if (view?.pane && view.pane.parentElement !== container) container.appendChild(view.pane);
  }
  for (const id of ids) {
    const view = state.views.get(id);
    if (view) drawView(view);
  }
}

function activeView() {
  const sel = state.snapshot?.selectedAccountId || state.accountId;
  return state.views.get(sel) || state.views.values().next().value || null;
}

function drawView(view) {
  const canvas = view.canvas;
  const ctx = view.ctx;
  if (!canvas || !ctx) return;
  const rect = canvas.getBoundingClientRect();
  const W = Math.max(1, Math.floor(rect.width));
  const H = Math.max(1, Math.floor(rect.height));
  const dpr = window.devicePixelRatio || 1;
  if (canvas.width !== Math.floor(W * dpr) || canvas.height !== Math.floor(H * dpr)) {
    canvas.width = Math.floor(W * dpr);
    canvas.height = Math.floor(H * dpr);
  }
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, W, H);
  ctx.fillStyle = '#0b1020';
  ctx.fillRect(0, 0, W, H);

  const snap = state.snapshot;
  if (!snap) return;
  const obs = view.obs;
  const currentPos = obs?.position || null;
  const rawPos = currentPos || view.lastPos || null;
  const pos = rawPos && (rawPos.dimension || 'minecraft:overworld') === view.dimension ? rawPos : null;
  const isLastPos = Boolean(pos && !currentPos);
  const toX = (x) => W / 2 + (Number(x) - view.view.cx) * view.view.scale;
  const toY = (z) => H / 2 + (Number(z) - view.view.cz) * view.view.scale;
  const scale = view.view.scale;

  const step = STEP_CANDIDATES.find((s) => s * scale >= 64) || 1000000;
  const x0 = view.view.cx - W / 2 / scale;
  const x1 = view.view.cx + W / 2 / scale;
  const z0 = view.view.cz - H / 2 / scale;
  const z1 = view.view.cz + H / 2 / scale;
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

  if (state.showBase) {
    for (const r of snap.memory?.base?.regions || []) {
      if (r.dimension && r.dimension !== view.dimension) continue;
      const rx = toX(r.minX); const ry = toY(r.minZ);
      const rw = (Number(r.maxX) - Number(r.minX)) * scale;
      const rh = (Number(r.maxZ) - Number(r.minZ)) * scale;
      if (rx + rw < 0 || ry + rh < 0 || rx > W || ry > H) continue;
      ctx.fillStyle = 'rgba(96, 165, 250, 0.10)';
      ctx.strokeStyle = 'rgba(96, 165, 250, 0.65)';
      ctx.fillRect(rx, ry, rw, rh);
      ctx.strokeRect(rx, ry, rw, rh);
      if (r.name) {
        ctx.fillStyle = 'rgba(147, 197, 253, 0.85)';
        ctx.font = '11px "Segoe UI", sans-serif';
        ctx.fillText(r.name, rx + 4, ry + 4);
      }
    }
  }

  for (const c of snap.memory?.storage?.chests || []) {
    if (c.dimension && c.dimension !== view.dimension) continue;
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

  if (state.showWaypoints) {
    const waypoints = (snap.memory?.waypoints || []).filter((w) => (w.dimension || 'minecraft:overworld') === view.dimension);
    for (const w of waypoints) {
      const px = toX(w.x); const py = toY(w.z);
      if (px < -40 || py < -30 || px > W + 40 || py > H + 30) continue;
      const selected = view.selectedWaypoint === w.name;
      const col = XAERO_COLORS[Math.abs(Number(w.color) || 0) % XAERO_COLORS.length] || '#6ee7b7';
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

  if (state.showPlayers) {
    for (const p of obs?.nearbyPlayers || []) {
      if (!Number.isFinite(Number(p.x)) || !Number.isFinite(Number(p.z))) continue;
      if (p.dimension && p.dimension !== view.dimension) continue;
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

  if (view.trail.length > 1) {
    ctx.beginPath();
    view.trail.forEach(([x, z], i) => {
      const px = toX(x); const py = toY(z);
      if (i === 0) ctx.moveTo(px, py); else ctx.lineTo(px, py);
    });
    ctx.strokeStyle = 'rgba(245, 158, 11, 0.85)';
    ctx.lineWidth = 2;
    ctx.stroke();
  }

  if (pos) {
    const px = toX(pos.x); const py = toY(pos.z);
    ctx.beginPath(); ctx.arc(px, py, 9, 0, Math.PI * 2);
    ctx.fillStyle = isLastPos ? 'rgba(245, 158, 11, 0.16)' : 'rgba(110, 231, 183, 0.16)';
    ctx.fill();
    ctx.beginPath(); ctx.arc(px, py, 5, 0, Math.PI * 2);
    ctx.fillStyle = isLastPos ? '#f59e0b' : '#6ee7b7';
    ctx.fill();
    ctx.strokeStyle = '#052e24';
    ctx.lineWidth = 1.5;
    ctx.stroke();
    ctx.font = 'bold 12px "Segoe UI", sans-serif';
    ctx.fillStyle = isLastPos ? '#fcd34d' : '#a7f3d0';
    ctx.fillText(isLastPos ? '上次位置' : '机器人', px + 11, py - 7);
  }

  ctx.textBaseline = 'alphabetic';
}

/* ------------------------------------------------------------------ stream */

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
  syncMapViews(snap);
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

function selectAccount(id) {
  if (!id) return;
  state.accountId = id;
  const sel = $('accountSelect');
  if (sel.value !== id) sel.value = id;
  const u = new URL(location.href);
  u.searchParams.set('account', id);
  history.replaceState(null, '', u.toString());
  connect();
}

$('accountSelect').addEventListener('change', (ev) => selectAccount(ev.target.value));
$('showBase').addEventListener('change', (ev) => { state.showBase = ev.target.checked; for (const v of state.views.values()) drawView(v); });
$('showWaypoints').addEventListener('change', (ev) => { state.showWaypoints = ev.target.checked; for (const v of state.views.values()) drawView(v); });
$('showPlayers').addEventListener('change', (ev) => { state.showPlayers = ev.target.checked; for (const v of state.views.values()) drawView(v); });

loadLastPositions();
connect();
