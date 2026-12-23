#!/usr/bin/env node
// Standalone fake runner for manual end-to-end checks on the server or from the PC.
//
//   node test/fake-runner.mjs --url ws://127.0.0.1:8791/ws/runner --seed /root/ai-2b2t/seed.json
//   node test/fake-runner.mjs --url ws://127.0.0.1:8791/ws/runner --token <runnerToken>
//
// Token resolution: --token, HUB_RUNNER_TOKEN, AI2B2T_RUNNER_TOKEN, then hub.runnerToken
// from the seed file (--seed, default <root>/seed.json). Tokens are never printed.
// Built-in RPC stubs: ping, status, echo, slow {delayMs}, fail {code,message}, hang.
// Prints one JSON event per line (connected/request/response/replaced/closed/error).

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { FakeRunner } from './lib/fake-runner.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLOUD_DIR = path.resolve(HERE, '..');
const ROOT_DIR = path.resolve(CLOUD_DIR, '..');

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith('--')) continue;
    const key = arg.slice(2);
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith('--')) {
      out[key] = next;
      i += 1;
    } else {
      out[key] = true;
    }
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
if (args.help) {
  console.log(`Usage: node test/fake-runner.mjs [--url ws://127.0.0.1:8791/ws/runner] [--token T]
       [--seed /root/ai-2b2t/seed.json] [--name fake-runner] [--heartbeat 2000] [--duration 0]`);
  process.exit(0);
}

const url = String(args.url || process.env.HUB_WS_URL || 'ws://127.0.0.1:8791/ws/runner');
const name = String(args.name || 'fake-runner');
const heartbeatMs = Number(args.heartbeat ?? 2000);
const durationMs = Number(args.duration ?? 0);
const seedFile = String(args.seed || process.env.AI2B2T_SEED_FILE || path.join(ROOT_DIR, 'seed.json'));

let token = args.token || process.env.HUB_RUNNER_TOKEN || process.env.AI2B2T_RUNNER_TOKEN || '';
if (!token) {
  try {
    const seed = JSON.parse(fs.readFileSync(seedFile, 'utf8'));
    token = seed?.hub?.runnerToken || seed?.runnerToken || '';
  } catch {
    /* handled below */
  }
}
if (!token || token === true) {
  console.error(`fake-runner: no runner token (use --token, HUB_RUNNER_TOKEN or a seed file at ${seedFile})`);
  process.exit(2);
}

const log = (event) => console.log(JSON.stringify({ ts: new Date().toISOString(), ...event }));

const runner = new FakeRunner({
  url,
  token: String(token),
  name,
  hostname: os.hostname(),
  version: '1.0.0-fake',
  heartbeatMs: heartbeatMs > 0 ? heartbeatMs : 0,
  onRequest: (msg) => log({ event: 'request', method: msg.method, id: msg.id }),
  onResponse: (res) => log({ event: 'response', id: res.id, ok: res.ok, ...(res.ok === false ? { error: res.error } : {}) }),
});

runner.closedPromise.then((closed) => {
  log({ event: 'closed', code: closed.code, reason: closed.reason, replaced: runner.replaced });
  process.exit(0);
});

let closing = false;
async function shutdown(reason) {
  if (closing) return;
  closing = true;
  log({ event: 'closing', reason });
  try {
    await runner.close(1000, reason, 2000);
  } catch {
    runner.terminate();
  }
  process.exit(0);
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

try {
  await runner.connect();
} catch (err) {
  log({ event: 'error', message: String(err?.message || err) });
  process.exit(1);
}
log({ event: 'connected', url: runner.safeUrl, name, heartbeatMs });
if (durationMs > 0) {
  setTimeout(() => shutdown('duration elapsed'), durationMs);
}
