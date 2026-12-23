#!/usr/bin/env node
// Local integration test: spawns the real hub (hub.mjs) on a throwaway port with
// throwaway data/seed, then exercises HTTP + WebSocket, restarts the process to
// prove persistence, and checks that logs contain no secrets.
//
//   node test/integration.test.mjs
//
// Uses only Node >= 22 + the `ws` dependency already installed in cloud/node_modules.

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { HubClient, sleep, waitFor } from './lib/hub-client.mjs';
import { FakeRunner } from './lib/fake-runner.mjs';

const CLOUD_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const AGENT_TOKEN = 'integration-agent-token-0123456789abcdef';
const RUNNER_TOKEN = 'integration-runner-token-0123456789abcdef';
const STATE_KEY = 'integration-state-key-0123456789abcdef0123456789abcdef';
const SEED = [
  { id: 'owner', name: 'BotOwner', password: 'pw-owner-integration', role: 'owner', enabled: true, autoRegister: true },
  { id: 'primary', name: 'BotPrimary', password: 'pw-primary-integration', role: 'primary', enabled: true, autoRegister: true },
];
const ALT_PW_1 = 'pw-alt-one-integration';
const ALT_PW_2 = 'pw-alt-two-integration';

const results = [];
let failed = 0;

function check(name, fn) {
  return Promise.resolve()
    .then(fn)
    .then((evidence) => {
      results.push({ name, ok: true, evidence });
      console.log(`PASS ${name}`);
    })
    .catch((err) => {
      failed += 1;
      results.push({ name, ok: false, error: err?.message || String(err) });
      console.log(`FAIL ${name}: ${err?.message || err}`);
    });
}

function expect(cond, msg) {
  if (!cond) throw new Error(msg);
}

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

function startHub(port, root) {
  const env = { ...process.env };
  // Never inherit real deployment secrets from the environment.
  for (const key of Object.keys(env)) {
    if (key.startsWith('AI2B2T_') || key.startsWith('HUB_')) delete env[key];
  }
  Object.assign(env, {
    AI2B2T_AGENT_TOKEN: AGENT_TOKEN,
    AI2B2T_RUNNER_TOKEN: RUNNER_TOKEN,
    AI2B2T_STATE_KEY: STATE_KEY,
    AI2B2T_HOST: '127.0.0.1',
    AI2B2T_PORT: String(port),
    AI2B2T_ROOT: root,
    AI2B2T_DATA_DIR: path.join(root, 'data'),
    AI2B2T_LOG_DIR: path.join(root, 'logs'),
    AI2B2T_SEED_FILE: path.join(root, 'seed.json'),
    AI2B2T_LOG_STDOUT: '1',
  });
  const child = spawn(process.execPath, [path.join(CLOUD_DIR, 'hub.mjs')], {
    cwd: CLOUD_DIR,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.on('data', (d) => {
    output += d.toString();
  });
  child.stderr.on('data', (d) => {
    output += d.toString();
  });
  return { child, output: () => output };
}

function stopHub(proc, timeoutMs = 6000) {
  return new Promise((resolve) => {
    if (proc.child.exitCode !== null || proc.child.signalCode !== null) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      try {
        proc.child.kill('SIGKILL');
      } catch {
        /* ignore */
      }
    }, timeoutMs);
    proc.child.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
    try {
      proc.child.kill('SIGTERM');
    } catch {
      /* ignore */
    }
  });
}

async function waitHealthy(baseUrl, proc, timeoutMs = 12000) {
  const client = new HubClient({ baseUrl, agentToken: AGENT_TOKEN, runnerToken: RUNNER_TOKEN });
  try {
    return await waitFor(
      async () => {
        try {
          const r = await client.request('GET', '/api/health', { auth: 'none', timeoutMs: 1500 });
          return r.status === 200 && r.json?.ok === true ? r.json : null;
        } catch {
          return null;
        }
      },
      { timeoutMs, intervalMs: 100, label: 'hub health' },
    );
  } catch (err) {
    throw new Error(`${err.message}\n--- hub output ---\n${proc.output().slice(-3000)}`);
  }
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ai2b2t-integration-'));
fs.mkdirSync(path.join(root, 'data'), { recursive: true });
fs.mkdirSync(path.join(root, 'logs'), { recursive: true });
fs.writeFileSync(path.join(root, 'seed.json'), JSON.stringify({ accounts: SEED }, null, 2));

let proc = null;
let fake = null;
let hubRestartPendingJob = null;

try {
  const port = await freePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const wsUrl = `ws://127.0.0.1:${port}/ws/runner`;
  proc = startHub(port, root);
  const health0 = await waitHealthy(baseUrl, proc);
  const client = new HubClient({ baseUrl, agentToken: AGENT_TOKEN, runnerToken: RUNNER_TOKEN });
  const ws = () => new FakeRunner({ url: wsUrl, token: RUNNER_TOKEN, name: 'fake-runner-it', heartbeatMs: 1500 });

  await check('health + no-auth 401 + auth role separation', async () => {
    expect(health0.runnerOnline === false, 'runnerOnline should start false');
    const none = await client.request('GET', '/api/state', { auth: 'none' });
    expect(none.status === 401 && none.json?.error?.code === 'unauthorized', `no-auth: ${none.status}`);
    const wrong = await client.request('GET', '/api/state', { token: 'nope' });
    expect(wrong.status === 401, 'wrong token accepted');
    const runnerOnAgent = await client.request('GET', '/api/state', { token: RUNNER_TOKEN });
    expect(runnerOnAgent.status === 401, 'runner token accepted on agent route');
    const agentOnRunner = await client.request('GET', '/api/runner/config', { token: AGENT_TOKEN });
    expect(agentOnRunner.status === 401, 'agent token accepted on runner route');
    const ok = await client.request('GET', '/api/state');
    expect(ok.status === 200 && ok.json?.ok === true, 'agent token rejected');
    expect(ok.json.runner === null, 'runner should be null before any connection');
    return { status: ok.status, keys: Object.keys(ok.json) };
  });

  await check('plan: POST/GET roundtrip, merge, replacement, validation', async () => {
    const r = await client.request('POST', '/api/plan', {
      body: { goal: 'it goal', steps: [{ id: 'a', title: 'A', status: 'pending' }, { id: 'b', title: 'B', status: 'pending' }], currentStepId: 'a', nextStep: 'b', notes: 'n', updatedBy: 'it' },
    });
    expect(r.json?.ok === true && r.json.plan.updatedBy === 'it', 'POST plan failed');
    const got = await client.request('GET', '/api/plan');
    expect(got.json.plan.goal === 'it goal' && got.json.plan.steps.length === 2, 'GET plan mismatch');
    const merged = await client.request('POST', '/api/plan', { body: { notes: 'n2' } });
    expect(merged.json.plan.goal === 'it goal' && merged.json.plan.updatedBy === 'agent' && merged.json.plan.notes === 'n2', 'merge failed');
    const rep = await client.request('POST', '/api/plan', { body: { steps: [{ id: 'c', title: 'C', status: 'done' }] } });
    expect(rep.json.plan.steps.length === 1 && rep.json.plan.currentStepId === null, 'replacement failed');
    const bad = await client.request('POST', '/api/plan', { body: { steps: [{ id: 'x', title: 'x', status: 'nope' }] } });
    expect(bad.status === 400 && bad.json.error.code === 'validation_error', 'invalid plan accepted');
    const dangling = await client.request('POST', '/api/plan', { body: { currentStepId: 'ghost' } });
    expect(dangling.status === 400, 'dangling currentStepId accepted');
    return { updatedAt: merged.json.plan.updatedAt };
  });

  await check('memory: set/delete roundtrip + size limit', async () => {
    const r = await client.request('POST', '/api/memory', { body: { set: { 'it:obj': { a: 1 }, 'it:str': 'v', 'it:null': null }, updatedBy: 'it' } });
    expect(r.json?.ok === true && r.json.memory['it:obj'].a === 1, 'set failed');
    const got = await client.request('GET', '/api/memory');
    expect(got.json.memory['it:str'] === 'v', 'GET memory mismatch');
    const del = await client.request('POST', '/api/memory', { body: { delete: ['it:obj', 'it:str', 'it:null'] } });
    expect(!('it:obj' in del.json.memory), 'delete failed');
    const big = await client.request('POST', '/api/memory', { body: { set: { big: 'x'.repeat(200 * 1024) } } });
    expect(big.status === 400 && big.json.error.code === 'memory_limit_exceeded', 'limit not enforced');
    return { keys: Object.keys(del.json.memory).length };
  });

  await check('accounts: public hides passwords, runner config decrypts, fresh read after upsert', async () => {
    const list = await client.request('POST', '/api/accounts', { body: { action: 'list' } });
    expect(list.json.accounts.length === 2 && !list.text.includes('"password"'), 'list projection wrong');
    const rc = await client.request('GET', '/api/runner/config', { auth: 'runner' });
    expect(rc.json.accounts.find((a) => a.id === 'owner').password === SEED[0].password, 'owner password mismatch');
    expect(rc.json.accounts.find((a) => a.id === 'primary').password === SEED[1].password, 'primary password mismatch');
    expect(rc.json.hub.name === 'ai2b2t-hub', 'hub name wrong');

    const up = await client.request('POST', '/api/accounts', { body: { action: 'upsert', account: { id: 'alt', name: 'Alt', password: ALT_PW_1, role: 'alt', enabled: false } } });
    expect(up.json?.ok === true && !up.text.includes(ALT_PW_1), 'upsert leaked password');
    const rc2 = await client.request('GET', '/api/runner/config', { auth: 'runner' });
    const alt = rc2.json.accounts.find((a) => a.id === 'alt');
    expect(alt?.password === ALT_PW_1 && alt.enabled === false, 'runner config not fresh/plaintext');
    const upd = await client.request('POST', '/api/accounts', { body: { action: 'upsert', account: { id: 'alt', password: ALT_PW_2 } } });
    expect(upd.json?.ok === true && !upd.text.includes(ALT_PW_2), 'password update leaked');
    const rc3 = await client.request('GET', '/api/runner/config', { auth: 'runner' });
    expect(rc3.json.accounts.find((a) => a.id === 'alt').password === ALT_PW_2, 'password update not picked up');
    expect(rc3.json.accounts.find((a) => a.id === 'alt').name === 'Alt', 'omitted name was clobbered');

    const raw = fs.readFileSync(path.join(root, 'data', 'accounts.json'), 'utf8');
    for (const secret of [ALT_PW_1, ALT_PW_2, ...SEED.map((s) => s.password)]) {
      expect(!raw.includes(secret), 'accounts.json contains plaintext password');
    }
    return { accounts: list.json.accounts.length, freshRead: true };
  });

  await check('http errors: unknown route 404, wrong method 405, bad JSON 400, >1 MiB 413', async () => {
    const nf = await client.request('GET', '/api/nope');
    expect(nf.status === 404 && nf.json?.error?.code === 'not_found', `404: ${nf.status}`);
    const nr = await client.request('GET', '/api/rpc');
    expect(nr.status === 405 && nr.json?.error?.code === 'method_not_allowed' && /GET/.test(nr.headers.get('allow') || '') === false, `405: ${nr.status}`);
    expect((nr.headers.get('allow') || '').includes('POST'), 'Allow header missing POST');
    const badJson = await client.request('POST', '/api/plan', { rawBody: '{"goal":' });
    expect(badJson.status === 400 && badJson.json?.error?.code === 'invalid_json', `bad json: ${badJson.status}`);
    const notObject = await client.request('POST', '/api/plan', { rawBody: '[1,2,3]' });
    expect(notObject.status === 400 && notObject.json?.error?.code === 'invalid_body', `array body: ${notObject.status}`);
    const big = await client.request('POST', '/api/memory', { rawBody: `{"set":{"big":"${'x'.repeat(1024 * 1024)}"}}`, timeoutMs: 20000 });
    expect(big.status === 413 && big.json?.error?.code === 'payload_too_large', `oversized body: ${big.status} ${big.json?.error?.code}`);
    const log = await client.request('POST', '/api/log', { body: { level: 'info', message: `it-log-marker ${AGENT_TOKEN}`, data: { auth: AGENT_TOKEN } } });
    expect(log.status === 200 && log.json?.ok === true, 'POST /api/log failed');
    return { statuses: { notFound: nf.status, wrongMethod: nr.status, badJson: badJson.status, arrayBody: notObject.status, tooLarge: big.status } };
  });

  await check('ws: fake runner connect, echo, slow pending, error passthrough, disconnect -> runner_offline', async () => {
    fake = ws();
    await fake.connect();
    const health = await waitFor(async () => {
      const h = await client.request('GET', '/api/health', { auth: 'none' });
      return h.json?.runnerOnline === true ? h.json : null;
    }, { timeoutMs: 6000, label: 'runner online' });

    const st = await client.request('GET', '/api/state');
    expect(st.json.runner?.online === true && st.json.runner.runner.name === 'fake-runner-it', 'runner state not visible');
    expect(st.json.runner.accounts[0].phase === 'main', 'runner account state missing');

    const echo = await client.request('POST', '/api/rpc', { body: { method: 'echo', params: { x: 1 }, waitMs: 4000 }, timeoutMs: 12000 });
    expect(echo.json?.ok === true && echo.json.result.params.x === 1, `echo failed: ${JSON.stringify(echo.json)}`);

    const fail = await client.request('POST', '/api/rpc', { body: { method: 'fail', params: { code: 'it_fail', message: 'nope' }, waitMs: 4000 } });
    expect(fail.status === 200 && fail.json?.ok === false && fail.json.error.code === 'it_fail', `fail passthrough: ${JSON.stringify(fail.json)}`);

    const slow = await client.request('POST', '/api/rpc', { body: { method: 'slow', params: { delayMs: 1300, tag: 'it' }, waitMs: 200 } });
    expect(slow.json?.ok === true && slow.json.pending === true && slow.json.jobId, `expected pending: ${JSON.stringify(slow.json)}`);
    const job = await waitFor(async () => {
      const j = await client.request('GET', `/api/jobs/${slow.json.jobId}`);
      return j.json?.job?.status === 'done' ? j.json.job : null;
    }, { timeoutMs: 6000, intervalMs: 120, label: 'slow job done' });
    expect(job.result?.tag === 'it', 'slow result mismatch');

    const hang = await client.request('POST', '/api/rpc', { body: { method: 'hang', waitMs: 150 } });
    expect(hang.json?.pending === true, 'hang not pending');
    await fake.close(1000, 'it-disconnect');
    fake = null;
    const failedJob = await waitFor(async () => {
      const j = await client.request('GET', `/api/jobs/${hang.json.jobId}`);
      return j.json?.job?.status === 'failed' ? j.json.job : null;
    }, { timeoutMs: 5000, intervalMs: 120, label: 'hang job failed' });
    expect(failedJob.error?.code === 'runner_offline', `job error ${failedJob.error?.code}`);
    await waitFor(async () => {
      const h = await client.request('GET', '/api/health', { auth: 'none' });
      return h.json?.runnerOnline === false;
    }, { timeoutMs: 5000, label: 'runner offline' });
    const off = await client.request('POST', '/api/rpc', { body: { method: 'ping', waitMs: 500 } });
    expect(off.status === 200 && off.json?.ok === false && off.json.error.code === 'runner_offline', 'expected runner_offline');
    const stOff = await client.request('GET', '/api/state');
    expect(stOff.json.runner?.online === false && stOff.json.runner.accounts.length === 1, 'offline snapshot not kept');
    return { healthRunnerOnline: health.runnerOnline, jobId: slow.json.jobId, failedJob: failedJob.error };
  });

  await check('ws: wrong token 401; replacement (replaced + 4001); header auth; expires', async () => {
    const bad = new FakeRunner({ url: wsUrl, token: 'wrong-runner-token', name: 'bad' });
    let caught = null;
    try {
      await bad.connect();
    } catch (err) {
      caught = err;
    }
    expect(caught && /401/.test(caught.message), `wrong token not rejected: ${caught?.message}`);
    await sleep(100);

    const a = new FakeRunner({ url: wsUrl, token: RUNNER_TOKEN, name: 'it-A' });
    await a.connect();
    await waitFor(async () => (await client.request('GET', '/api/health', { auth: 'none' })).json?.runnerOnline === true, { timeoutMs: 5000, label: 'A online' });
    const b = new FakeRunner({ url: wsUrl, token: RUNNER_TOKEN, name: 'it-B' });
    await b.connect();
    const closedA = await waitFor(() => a.closed, { timeoutMs: 5000, intervalMs: 100, label: 'A closed' });
    expect(a.replaced === true, 'A did not get replaced');
    expect(closedA.code === 4001, `A close code ${closedA.code}`);
    await waitFor(async () => (await client.request('GET', '/api/state')).json?.runner?.runner?.name === 'it-B', { timeoutMs: 5000, label: 'B visible' });
    const ping = await client.request('POST', '/api/rpc', { body: { method: 'ping', waitMs: 3000 } });
    expect(ping.json?.ok === true && ping.json.result.runner === 'it-B', 'RPC via B failed');
    await b.close(1000, 'it-end');

    const h = new FakeRunner({ url: wsUrl, token: RUNNER_TOKEN, tokenMode: 'header', name: 'it-header' });
    await h.connect();
    await waitFor(async () => (await client.request('GET', '/api/state')).json?.runner?.runner?.name === 'it-header', { timeoutMs: 5000, label: 'header runner visible' });
    const ping2 = await client.request('POST', '/api/rpc', { body: { method: 'ping', waitMs: 3000 } });
    expect(ping2.json?.ok === true, 'RPC via header-auth runner failed');
    await h.close(1000, 'it-end');
    await waitFor(async () => (await client.request('GET', '/api/health', { auth: 'none' })).json?.runnerOnline === false, { timeoutMs: 5000, label: 'offline' });
    return { wrongToken: '401', replaced: true, closeCode: closedA.code, headerAuth: true };
  });

  await check('restart: plan/memory/accounts persist, changed password survives seed, pending job marked failed, runner offline', async () => {
    // Put the hub into a state worth persisting, including a pending job.
    await client.request('POST', '/api/plan', { body: { goal: 'persist goal', steps: [{ id: 'p1', title: 'Persist', status: 'in_progress' }], currentStepId: 'p1', nextStep: 'p2', notes: 'persist notes', updatedBy: 'it' } });
    await client.request('POST', '/api/memory', { body: { set: { persist: { a: 1 }, 'persist:str': 'kept' } } });
    fake = ws();
    await fake.connect();
    await waitFor(async () => (await client.request('GET', '/api/health', { auth: 'none' })).json?.runnerOnline === true, { timeoutMs: 5000, label: 'runner online before restart' });
    const hang = await client.request('POST', '/api/rpc', { body: { method: 'hang', waitMs: 150 } });
    expect(hang.json?.pending === true, 'expected pending job before restart');
    hubRestartPendingJob = hang.json.jobId;

    // Kill the hub while the runner is still connected and the job is pending:
    // on Linux the graceful shutdown fails the job with hub_shutdown; on Windows
    // the forced stop leaves it pending in jobs.json, and the next start marks it
    // hub_restarted. Either way it must not stay pending.
    await stopHub(proc);
    if (fake) {
      await fake.close(1000, 'it-restart').catch(() => fake.terminate());
      fake = null;
    }
    const oldOutput = proc.output();
    const port2 = await freePort();
    proc = startHub(port2, root);
    const health = await waitHealthy(`http://127.0.0.1:${port2}`, proc);
    const client2 = new HubClient({ baseUrl: `http://127.0.0.1:${port2}`, agentToken: AGENT_TOKEN, runnerToken: RUNNER_TOKEN });
    expect(health.runnerOnline === false, 'runner should be offline after restart');

    const plan = await client2.request('GET', '/api/plan');
    expect(plan.json.plan.goal === 'persist goal' && plan.json.plan.notes === 'persist notes' && plan.json.plan.steps[0].id === 'p1', 'plan not persisted');
    const mem = await client2.request('GET', '/api/memory');
    expect(mem.json.memory.persist?.a === 1 && mem.json.memory['persist:str'] === 'kept', 'memory not persisted');
    const rc = await client2.request('GET', '/api/runner/config', { auth: 'runner' });
    expect(rc.json.accounts.find((a) => a.id === 'alt')?.password === ALT_PW_2, 'changed alt password not persisted / overwritten by seed');
    expect(rc.json.accounts.find((a) => a.id === 'owner')?.password === SEED[0].password, 'owner password lost');
    expect(rc.json.accounts.length === 3, `expected 3 accounts, got ${rc.json.accounts.length}`);

    const job = await client2.request('GET', `/api/jobs/${hubRestartPendingJob}`);
    expect(job.status === 200 && job.json.job.status === 'failed', `pending job not marked failed after restart: ${JSON.stringify(job.json)}`);
    expect(['hub_restarted', 'hub_shutdown'].includes(job.json.job.error?.code), `unexpected restart job error ${job.json.job.error?.code}`);

    const st = await client2.request('GET', '/api/state');
    expect(st.json.runner === null || st.json.runner.online === false, 'runner should be offline after restart');
    // The previous runner snapshot survives as offline when it was persisted.
    const runtime = JSON.parse(fs.readFileSync(path.join(root, 'data', 'runtime.json'), 'utf8'));
    expect(runtime.runner === null || runtime.runner.online === false, 'runtime.json runner.online should be false after restart');

    // Secrets absent from logs and state files.
    const logText = fs.readFileSync(path.join(root, 'logs', 'hub.log'), 'utf8');
    for (const secret of [AGENT_TOKEN, RUNNER_TOKEN, STATE_KEY, ...SEED.map((s) => s.password), ALT_PW_1, ALT_PW_2]) {
      expect(!logText.includes(secret), 'hub.log contains a secret');
    }
    expect(logText.includes('[REDACTED]'), 'expected [REDACTED] in redacted agent log line');
    const runtimeText = fs.readFileSync(path.join(root, 'data', 'runtime.json'), 'utf8');
    expect(!runtimeText.includes(AGENT_TOKEN), 'runtime.json contains a token');
    expect(!oldOutput.includes(RUNNER_TOKEN), 'hub startup output contains runner token');
    const accountsText = fs.readFileSync(path.join(root, 'data', 'accounts.json'), 'utf8');
    for (const secret of [...SEED.map((s) => s.password), ALT_PW_1, ALT_PW_2]) {
      expect(!accountsText.includes(secret), 'accounts.json contains plaintext password');
    }
    return {
      port: port2,
      planPersisted: true,
      memoryPersisted: true,
      altPasswordPersisted: true,
      jobAfterRestart: { id: hubRestartPendingJob, status: job.json.job.status, error: job.json.job.error },
      runtimeRunnerOnline: runtime.runner?.online ?? null,
      secretsInLogs: false,
    };
  });

  if (fake) {
    await fake.close(1000, 'cleanup').catch(() => fake.terminate());
    fake = null;
  }
} catch (err) {
  failed += 1;
  console.error(`FATAL: ${err?.stack || err}`);
  if (proc) console.error(`--- hub output (tail) ---\n${proc.output().slice(-4000)}`);
} finally {
  if (fake) fake.terminate();
  if (proc) await stopHub(proc);
  try {
    fs.rmSync(root, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
}

console.log('');
console.log(`summary: ${results.filter((r) => r.ok).length}/${results.length} checks passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
