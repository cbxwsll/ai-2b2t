#!/usr/bin/env node
// Local read-only dashboard for ai-2b2t.
// Binds 127.0.0.1 by default and reads the hub URL/token from .secrets/hub.json.
// No tokens are sent to the browser; only plan/memory/account state and a
// compact observation are exposed on the local port.
import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const PUBLIC_DIR = path.join(HERE, 'public');
const PORT = Number(process.env.AI2B2T_DASHBOARD_PORT || 8899);
const HOST = process.env.AI2B2T_DASHBOARD_HOST || '127.0.0.1';
const SECRETS_FILE = process.env.AI2B2T_SECRETS_FILE || path.join(ROOT, '.secrets', 'hub.json');
const POLL_MS = Math.max(1000, Number(process.env.AI2B2T_DASHBOARD_POLL_MS || 2500));
let hubUrl = process.env.AI2B2T_HUB_URL || '';
let agentToken = process.env.AI2B2T_AGENT_TOKEN || '';

if (!agentToken || !hubUrl) {
  try {
    const secrets = JSON.parse(await fs.readFile(SECRETS_FILE, 'utf8'));
    hubUrl = hubUrl || secrets.hub?.publicUrl || '';
    agentToken = agentToken || secrets.hub?.agentToken || '';
  } catch (err) {
    console.error(`Cannot read ${SECRETS_FILE}: ${err.message}`);
  }
}
hubUrl = String(hubUrl || 'http://127.0.0.1:8791').replace(/\/+$/, '');
if (!agentToken) {
  console.error('Missing agent token. Set AI2B2T_AGENT_TOKEN or configure .secrets/hub.json (hub.agentToken).');
  process.exit(1);
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
};

async function hubRequest(method, pathname, body, timeoutMs = 15000) {
  const headers = { Authorization: `Bearer ${agentToken}`, Accept: 'application/json' };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const response = await fetch(`${hubUrl}${pathname}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await response.text();
  let data;
  try { data = text ? JSON.parse(text) : null; } catch { throw new Error(`hub returned non-JSON (HTTP ${response.status})`); }
  if (!response.ok || (data && data.ok === false)) {
    throw new Error(data?.error?.message || `hub HTTP ${response.status}`);
  }
  return data || {};
}

function mergeAccounts(cloudAccounts, runnerAccounts) {
  const map = new Map();
  for (const a of Array.isArray(cloudAccounts) ? cloudAccounts : []) {
    if (!a || !a.id) continue;
    map.set(a.id, { id: a.id, name: a.name, role: a.role, enabled: a.enabled !== false, registered: a.registered === true, autoRegister: a.autoRegister === true });
  }
  for (const a of Array.isArray(runnerAccounts) ? runnerAccounts : []) {
    if (!a || !a.id) continue;
    const base = map.get(a.id) || { id: a.id, name: a.name, role: a.role };
    map.set(a.id, {
      ...base,
      id: a.id,
      name: a.name ?? base.name,
      role: a.role ?? base.role,
      phase: a.phase ?? null,
      running: a.running === true,
      server: a.server ?? null,
      ...(a.queuePosition !== null && a.queuePosition !== undefined ? { queuePosition: a.queuePosition } : {}),
      ...(a.lastError ? { lastError: a.lastError } : {}),
      ...(a.jobId ? { jobId: a.jobId } : {}),
    });
  }
  return [...map.values()];
}

async function observeAccount(accountId) {
  const data = await hubRequest('POST', '/api/rpc', {
    method: 'observe',
    params: {
      accountId,
      includeInventory: true,
      includePlayers: true,
      includeEvents: false,
      chatCount: 12,
      privateMessageCount: 5,
    },
    waitMs: 3500,
  }, 14000);
  if (data.pending) return null;
  return data.result && typeof data.result === 'object' ? data.result : null;
}

async function buildSnapshot(requestedAccountId) {
  const state = await hubRequest('GET', '/api/state');
  const runner = state.runner && typeof state.runner === 'object' ? state.runner : { online: false };
  const cloudAccounts = Array.isArray(state.accounts) ? state.accounts : [];
  const runnerAccounts = Array.isArray(runner.accounts) ? runner.accounts : [];
  const accounts = mergeAccounts(cloudAccounts, runnerAccounts);

  let selectedAccountId = requestedAccountId || '';
  if (!selectedAccountId || !accounts.some((a) => a.id === selectedAccountId)) {
    selectedAccountId = runner.activeAccountId || '';
  }
  if (!selectedAccountId) {
    const running = accounts.find((a) => a.running && (a.phase === 'main' || a.phase === 'queue' || a.phase === 'compass'));
    selectedAccountId = running?.id || accounts[0]?.id || '';
  }
  const selected = accounts.find((a) => a.id === selectedAccountId) || null;
  // Observe every running account (at most 3 with the runner limits) so the
  // dashboard can show one live map per bot, side by side. Selected account
  // keeps a top-level `observation` for the sidebar for backwards compatibility.
  const runningAccounts = accounts.filter((a) => a.running).slice(0, 3);
  const observations = await Promise.all(runningAccounts.map(async (a) => {
    try {
      return { accountId: a.id, observation: await observeAccount(a.id) };
    } catch (err) {
      return { accountId: a.id, observation: { error: String(err?.message || err) } };
    }
  }));
  const observation = observations.find((o) => o.accountId === selectedAccountId)?.observation || null;

  const plan = state.plan && typeof state.plan === 'object' ? state.plan : {};
  const memory = state.memory && typeof state.memory === 'object' ? state.memory : {};
  return {
    ok: true,
    serverTime: state.serverTime || null,
    fetchedAt: new Date().toISOString(),
    selectedAccountId: selectedAccountId || null,
    runner: {
      online: runner.online !== false,
      name: runner.name || null,
      version: runner.version || null,
      updatedAt: runner.updatedAt || null,
      desired: Array.isArray(runner.desired) ? runner.desired : [],
      slots: runner.slots || null,
      activeAccountId: runner.activeAccountId || null,
    },
    accounts,
    plan: {
      goal: plan.goal || '',
      currentStepId: plan.currentStepId || null,
      nextStep: plan.nextStep || '',
      steps: Array.isArray(plan.steps) ? plan.steps : [],
      updatedAt: plan.updatedAt || null,
    },
    jobs: (Array.isArray(state.jobs) ? state.jobs : []).slice(0, 20).map((j) => ({
      id: j.id, method: j.method, status: j.status, startedAt: j.startedAt, finishedAt: j.finishedAt,
    })),
    memory: {
      waypoints: Array.isArray(memory.waypoints) ? memory.waypoints : [],
      base: memory.base && typeof memory.base === 'object' ? {
        regions: Array.isArray(memory.base.regions) ? memory.base.regions : [],
        markers: Array.isArray(memory.base.markers) ? memory.base.markers : [],
        exits: Array.isArray(memory.base.exits) ? memory.base.exits : [],
      } : {},
      storage: memory.storage && typeof memory.storage === 'object' ? {
        chests: Array.isArray(memory.storage.chests) ? memory.storage.chests : [],
        categories: memory.storage.categories || {},
      } : {},
      pearlPoints: memory.pearlPoints && typeof memory.pearlPoints === 'object' ? memory.pearlPoints : {},
    },
    observations,
    observation,
  };
}

function sendJson(res, status, body) {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(text);
}

async function serveStatic(res, pathname) {
  let rel = pathname === '/' ? '/index.html' : pathname;
  rel = decodeURIComponent(rel);
  if (!rel.startsWith('/') || rel.includes('..') || rel.includes('\\')) {
    res.writeHead(400); res.end('bad path'); return;
  }
  const file = path.resolve(PUBLIC_DIR, `.${rel}`);
  if (!file.startsWith(PUBLIC_DIR + path.sep) && file !== path.join(PUBLIC_DIR, 'index.html')) {
    res.writeHead(403); res.end('forbidden'); return;
  }
  try {
    const data = await fs.readFile(file);
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    });
    res.end(data);
  } catch {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('not found');
  }
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    if (req.method === 'GET' && url.pathname === '/api/health') {
      return sendJson(res, 200, { ok: true, service: 'ai2b2t-dashboard', pollMs: POLL_MS });
    }
    if (req.method === 'GET' && url.pathname === '/api/snapshot') {
      try {
        return sendJson(res, 200, await buildSnapshot(url.searchParams.get('account') || ''));
      } catch (err) {
        return sendJson(res, 502, { ok: false, error: String(err?.message || err) });
      }
    }
    if (req.method === 'GET' && url.pathname === '/api/stream') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        'Connection': 'keep-alive',
        'X-Accel-Buffering': 'no',
        'X-Content-Type-Options': 'nosniff',
      });
      res.write('retry: 3000\n\n');
      let closed = false;
      const timer = { id: null };
      req.on('close', () => { closed = true; if (timer.id) clearTimeout(timer.id); });
      const pump = async () => {
        if (closed) return;
        try {
          const snapshot = await buildSnapshot(url.searchParams.get('account') || '');
          if (!closed) res.write(`event: snapshot\ndata: ${JSON.stringify(snapshot)}\n\n`);
        } catch (err) {
          if (!closed) res.write(`event: hub-error\ndata: ${JSON.stringify({ message: String(err?.message || err) })}\n\n`);
        }
        if (!closed) timer.id = setTimeout(pump, POLL_MS);
      };
      await pump();
      return;
    }
    if (req.method === 'GET') {
      return await serveStatic(res, url.pathname);
    }
    res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('method not allowed');
  } catch (err) {
    if (!res.headersSent) sendJson(res, 500, { ok: false, error: String(err?.message || err) });
    else res.end();
  }
});

server.listen(PORT, HOST, () => {
  console.log(`ai2b2t dashboard: http://${HOST}:${PORT} (hub ${hubUrl})`);
  if (HOST !== '127.0.0.1' && HOST !== '::1' && HOST !== 'localhost') {
    console.warn('Warning: dashboard is bound to a non-loopback host; it exposes plan/memory/observation data.');
  }
});
