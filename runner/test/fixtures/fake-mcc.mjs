#!/usr/bin/env node
// Fake Minecraft Console Client process for runner integration tests.
//
// Launched exactly like the real MCC instance (the runner appends BasicIO):
//     node fake-mcc.mjs <config.ini> [--console.general.consolemode=classic] BasicIO
//
// It parses the generated TOML-ish config, walks the 2b2t.xin login phases,
// maintains the atomic state file and (after reaching main) exposes a fake
// Streamable-HTTP MCP server with in-memory gameplay state.
//
// Scenario control (env):
//   FAKE_MCC_SCENARIO=normal|crash_after_main|fail_login|bot_limited|slow_login|no_mcp|never_main
//   FAKE_MCC_STEP_MS=150        connecting/login/register/login_success/entering step
//   FAKE_MCC_QUEUE_MS=500       queue duration (emits queuePosition 2, 1, 0)
//   FAKE_MCC_MAIN_MS=800        crash_after_main delay after entering main
//   FAKE_MCC_NO_QUEUE=1         skip the queue phase
//   FAKE_MCC_SLOW_LOGIN_MS=3000 slow_login hold time in the login phase
//   FAKE_MCC_MCP_MODE=sse|json  MCP response mode (default sse)
//   FAKE_MCC_QUIT_FILE=<path>   optional file whose creation triggers a graceful stop
//
// Graceful stop: SIGTERM/SIGINT/SIGHUP/SIGBREAK (POSIX; Windows force-kills on
// SIGTERM so use the stdin console command, an MCP disconnect/quit tool, or
// FAKE_MCC_QUIT_FILE there), a `quit`/`stop`/`disconnect`/`exit` line on stdin
// (closed stdin is ignored), or mcc_disconnect/mcc_quit_client over MCP.
// A graceful stop writes phase=disconnected and exits 0.
//
// Never prints the account password or MCP auth token.

import fs from 'node:fs';
import path from 'node:path';
import { createFakeMcpServer } from './fake-mcp-server.mjs';

// ---------------------------------------------------------------------------
// Tiny TOML-ish config reader (sections, dotted keys, inline tables, strings)
// ---------------------------------------------------------------------------

function parseQuotedString(text) {
  const quote = text[0];
  const inner = text.slice(1, -1);
  if (quote === "'") return inner;
  let out = '';
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (ch !== '\\') {
      out += ch;
      continue;
    }
    const next = inner[++i];
    if (next === undefined) {
      out += '\\';
      break;
    }
    switch (next) {
      case 'n':
        out += '\n';
        break;
      case 'r':
        out += '\r';
        break;
      case 't':
        out += '\t';
        break;
      case 'b':
        out += '\b';
        break;
      case 'f':
        out += '\f';
        break;
      case '"':
        out += '"';
        break;
      case '\\':
        out += '\\';
        break;
      case 'u': {
        const hex = inner.slice(i + 1, i + 5);
        if (/^[0-9a-fA-F]{4}$/.test(hex)) {
          out += String.fromCharCode(parseInt(hex, 16));
          i += 4;
        } else {
          out += 'u';
        }
        break;
      }
      default:
        out += next;
    }
  }
  return out;
}

/** Remove a trailing `#` comment while respecting quoted strings. */
function stripTomlComment(line) {
  let out = '';
  let quote = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      out += ch;
      if (ch === '\\' && quote === '"' && i + 1 < line.length) {
        out += line[++i];
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      out += ch;
      continue;
    }
    if (ch === '#') break;
    out += ch;
  }
  return out.trim();
}

/** Split on a delimiter at brace/bracket depth 0, respecting quotes. */
function splitTopLevel(text, delimiter = ',') {
  const parts = [];
  let depth = 0;
  let quote = null;
  let current = '';
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      current += ch;
      if (ch === '\\' && quote === '"' && i + 1 < text.length) {
        current += text[++i];
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === '{' || ch === '[') {
      depth++;
      current += ch;
      continue;
    }
    if (ch === '}' || ch === ']') {
      depth--;
      current += ch;
      continue;
    }
    if (ch === delimiter && depth === 0) {
      parts.push(current);
      current = '';
      continue;
    }
    current += ch;
  }
  parts.push(current);
  return parts;
}

function unquoteKey(raw) {
  const text = raw.trim();
  if (text.length >= 2 && ((text.startsWith('"') && text.endsWith('"')) || (text.startsWith("'") && text.endsWith("'")))) {
    return parseQuotedString(text);
  }
  return text;
}

function parseTomlValue(raw) {
  const text = raw.trim();
  if (!text) return '';
  if (text.startsWith('"') || text.startsWith("'")) {
    return parseQuotedString(text);
  }
  if (text.startsWith('{')) {
    const end = text.lastIndexOf('}');
    const inner = text.slice(1, end >= 0 ? end : undefined);
    const obj = {};
    for (const part of splitTopLevel(inner, ',')) {
      const item = part.trim();
      if (!item) continue;
      const eq = item.indexOf('=');
      if (eq < 0) continue;
      const key = unquoteKey(item.slice(0, eq));
      obj[key] = parseTomlValue(item.slice(eq + 1));
    }
    return obj;
  }
  if (text === 'true') return true;
  if (text === 'false') return false;
  if (/^[+-]?\d+$/.test(text)) return Number(text);
  if (/^[+-]?(?:\d+\.\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(text)) return Number(text);
  if (text.startsWith('[')) {
    const end = text.lastIndexOf(']');
    const inner = text.slice(1, end >= 0 ? end : undefined).trim();
    if (!inner) return [];
    return splitTopLevel(inner, ',')
      .map((part) => part.trim())
      .filter((part) => part.length > 0)
      .map((part) => parseTomlValue(part));
  }
  return text;
}

function parseTomlFlat(text) {
  const flat = Object.create(null);
  let section = '';
  const lines = String(text).replace(/^\uFEFF/, '').split(/\r?\n/);
  for (const rawLine of lines) {
    const line = stripTomlComment(rawLine);
    if (!line) continue;
    if (line.startsWith('[')) {
      const match = /^\[\[?(.+?)\]\]?\s*$/.exec(line);
      if (match) {
        section = match[1].trim();
        continue;
      }
    }
    const eq = line.indexOf('=');
    if (eq < 0) continue;
    const keyRaw = line.slice(0, eq).trim();
    if (!keyRaw) continue;
    let key;
    if (keyRaw.startsWith('"') || keyRaw.startsWith("'")) {
      key = unquoteKey(keyRaw);
    } else {
      key = keyRaw
        .split('.')
        .map((part) => unquoteKey(part))
        .join('.');
    }
    const full = section ? `${section}.${key}` : key;
    flat[full] = parseTomlValue(line.slice(eq + 1));
  }
  return flat;
}

function makeConfigView(flat) {
  const lowerKeys = new Map();
  for (const key of Object.keys(flat)) lowerKeys.set(key.toLowerCase(), key);

  function lookupExact(pathText) {
    if (Object.prototype.hasOwnProperty.call(flat, pathText)) return { found: true, value: flat[pathText] };
    const key = lowerKeys.get(pathText.toLowerCase());
    if (key !== undefined) return { found: true, value: flat[key] };
    return { found: false, value: undefined };
  }

  function get(pathText) {
    const direct = lookupExact(pathText);
    if (direct.found) return direct.value;
    // Resolve through an inline table, e.g. `ChatBot.McpServer.Transport.Port`
    // where `ChatBot.McpServer.Transport` is `{ BindHost = ..., Port = ... }`.
    const parts = String(pathText).split('.');
    for (let i = parts.length - 1; i >= 1; i--) {
      const prefix = lookupExact(parts.slice(0, i).join('.'));
      if (!prefix.found) continue;
      let value = prefix.value;
      let ok = true;
      for (const part of parts.slice(i)) {
        if (value && typeof value === 'object' && !Array.isArray(value)) {
          const key = Object.keys(value).find((k) => k.toLowerCase() === part.toLowerCase());
          if (key === undefined) {
            ok = false;
            break;
          }
          value = value[key];
        } else {
          ok = false;
          break;
        }
      }
      if (ok) return value;
    }
    return undefined;
  }

  function getString(pathText, fallback = '') {
    const value = get(pathText);
    if (value === undefined || value === null) return fallback;
    return typeof value === 'string' ? value : String(value);
  }

  function getNumber(pathText, fallback) {
    const value = get(pathText);
    if (value === undefined || value === null || value === '') return fallback;
    const number = Number(value);
    return Number.isFinite(number) ? number : fallback;
  }

  function getBool(pathText, fallback) {
    const value = get(pathText);
    if (typeof value === 'boolean') return value;
    if (typeof value === 'string') {
      const normalized = value.trim().toLowerCase();
      if (normalized === 'true') return true;
      if (normalized === 'false') return false;
    }
    return fallback;
  }

  return { flat, get, getString, getNumber, getBool };
}

function readMccConfig(configPath) {
  const view = makeConfigView(parseTomlFlat(fs.readFileSync(configPath, 'utf8')));

  let account = '';
  const accountRaw = view.get('Main.General.Account');
  if (typeof accountRaw === 'string') {
    account = accountRaw.trim();
  } else if (accountRaw && typeof accountRaw === 'object') {
    const key = Object.keys(accountRaw).find((k) => k.toLowerCase() === 'login');
    if (key !== undefined) account = String(accountRaw[key] ?? '').trim();
  }
  if (!account) account = view.getString('ChatBot.Ai2b2t.Account', '').trim();
  if (!account) account = 'fake_account';

  let serverHost = '2b2t.xin';
  let serverPort = 25565;
  const serverRaw = view.get('Main.General.Server');
  if (typeof serverRaw === 'string') {
    const match = /^([^:]+?)(?::(\d+))?$/.exec(serverRaw.trim());
    if (match) {
      serverHost = match[1];
      if (match[2] !== undefined) serverPort = Number(match[2]);
    }
  } else if (serverRaw && typeof serverRaw === 'object') {
    const hostKey = Object.keys(serverRaw).find((k) => k.toLowerCase() === 'host');
    const portKey = Object.keys(serverRaw).find((k) => k.toLowerCase() === 'port');
    if (hostKey !== undefined) serverHost = String(serverRaw[hostKey] ?? serverHost);
    if (portKey !== undefined && Number.isFinite(Number(serverRaw[portKey]))) serverPort = Number(serverRaw[portKey]);
  }

  const stateFileRaw = view.getString('ChatBot.Ai2b2t.StateFile', '').trim();
  const stateFile = stateFileRaw
    ? path.resolve(path.dirname(configPath), stateFileRaw)
    : path.join(path.dirname(configPath), 'state.json');

  return {
    account,
    serverHost,
    serverPort,
    stateFile,
    stateFileConfigured: Boolean(stateFileRaw),
    botEnabled: view.getBool('ChatBot.Ai2b2t.Enabled', true),
    mcpEnabled: view.getBool('ChatBot.McpServer.Enabled', true),
    bindHost: view.getString('ChatBot.McpServer.Transport.BindHost', '127.0.0.1').trim() || '127.0.0.1',
    mcpPort: view.getNumber('ChatBot.McpServer.Transport.Port', 33333),
    route: view.getString('ChatBot.McpServer.Transport.Route', '/mcp').trim() || '/mcp',
    requireAuthToken: view.getBool('ChatBot.McpServer.Transport.RequireAuthToken', true),
    authTokenEnvVar:
      view.getString('ChatBot.McpServer.Transport.AuthTokenEnvVar', 'MCC_MCP_AUTH_TOKEN').trim() || 'MCC_MCP_AUTH_TOKEN',
  };
}

// ---------------------------------------------------------------------------
// CLI / env / config bootstrap
// ---------------------------------------------------------------------------

function findConfigArg(argv) {
  for (const raw of argv) {
    const arg = String(raw ?? '');
    if (!arg) continue;
    if (arg.startsWith('-')) continue; // --console.general.consolemode=classic and friends
    if (arg.toLowerCase() === 'basicio') continue;
    return arg;
  }
  return null;
}

function envInt(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? value : fallback;
}

function envFlag(name) {
  const raw = process.env[name];
  if (raw === undefined) return false;
  return ['1', 'true', 'yes', 'on'].includes(String(raw).trim().toLowerCase());
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));
}

function sleepSync(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.max(1, ms));
  } catch {
    // ignore
  }
}

const configArg = findConfigArg(process.argv.slice(2));
if (!configArg) {
  process.stderr.write('usage: node fake-mcc.mjs <config.ini> [--console.general.consolemode=classic] BasicIO\n');
  process.exit(2);
}
const configPath = path.resolve(configArg);
if (!fs.existsSync(configPath)) {
  process.stderr.write(`fake-mcc: config file not found: ${configPath}\n`);
  process.exit(2);
}

let config;
try {
  config = readMccConfig(configPath);
} catch (err) {
  process.stderr.write(`fake-mcc: failed to read config ${configPath}: ${err && err.message ? err.message : err}\n`);
  process.exit(2);
}

const {
  account,
  serverHost,
  serverPort,
  stateFile,
  stateFileConfigured,
  botEnabled,
  mcpEnabled,
  bindHost,
  mcpPort,
  route,
  requireAuthToken,
  authTokenEnvVar,
} = config;

const stepMs = envInt('FAKE_MCC_STEP_MS', 150);
const queueMs = envInt('FAKE_MCC_QUEUE_MS', 500);
const mainMs = envInt('FAKE_MCC_MAIN_MS', 800);
const slowLoginMs = envInt('FAKE_MCC_SLOW_LOGIN_MS', 3000);
const skipQueue = envFlag('FAKE_MCC_NO_QUEUE') || queueMs <= 0;
const quitFile = process.env.FAKE_MCC_QUIT_FILE || '';
const rawScenario = String(process.env.FAKE_MCC_SCENARIO || 'normal').trim().toLowerCase();
const KNOWN_SCENARIOS = ['normal', 'crash_after_main', 'fail_login', 'bot_limited', 'slow_login', 'no_mcp', 'never_main'];
const scenario = KNOWN_SCENARIOS.includes(rawScenario) ? rawScenario : 'normal';
const botStateEnabled = botEnabled;
let exitScheduled = false;

function log(message) {
  try {
    process.stdout.write(`[fake-mcc ${account}] ${message}\n`);
  } catch {
    // stdout closed
  }
}

if (rawScenario && !KNOWN_SCENARIOS.includes(rawScenario)) {
  log(`unknown FAKE_MCC_SCENARIO "${rawScenario}", using normal`);
}
if (!stateFileConfigured) log('StateFile missing in config; defaulting to state.json next to the config');
if (!botEnabled) log('ChatBot.Ai2b2t.Enabled is false; state file writes are disabled');

// ---------------------------------------------------------------------------
// State file (atomic tmp + rename) and in-memory fake gameplay state
// ---------------------------------------------------------------------------

const LOGIN_POSITION = Object.freeze({ x: 0.5, y: 64, z: 0.5, dimension: 'minecraft:overworld' });
const MAIN_POSITION = Object.freeze({ x: 123.5, y: 64, z: -45.5, dimension: 'minecraft:overworld' });

const state = {
  account,
  phase: 'connecting',
  connected: false,
  loggedIn: false,
  server: 'unknown',
  queuePosition: null,
  position: { ...LOGIN_POSITION },
  onlinePlayers: 0,
  prompt: 'none',
  quizQuestion: null,
  lastAnswer: null,
  lastError: null,
  gameMode: 2,
  updatedAt: new Date().toISOString(),
};

const fake = {
  position: { ...LOGIN_POSITION },
  health: 20,
  saturation: 5,
  gameMode: 0,
  currentSlot: 1,
  yaw: 0,
  pitch: 0,
  sneaking: false,
  sprinting: false,
  chat: [
    {
      timestampUtc: new Date(Date.now() - 2000).toISOString(),
      kind: 'system',
      text: '[2b2t.xin] Fake MCC joined the game',
      sender: null,
      message: null,
    },
    {
      timestampUtc: new Date(Date.now() - 1000).toISOString(),
      kind: 'chat',
      text: '<Steve> hello from spawn',
      sender: 'Steve',
      message: 'hello from spawn',
    },
  ],
};

const inventoryItems = [
  { slot: 36, type: 'Diamond', count: 3 },
  { slot: 37, type: 'IronPickaxe', count: 1 },
  { slot: 40, type: 'CookedBeef', count: 16 },
  { slot: 45, type: 'TotemOfUndying', count: 1 },
];
const dugBlocks = new Set();
const pendingTimers = new Set();
let stateTimer = null;
let mcpServer = null;
let stateWriteFailures = 0;

function applyState(patch) {
  if (!patch) return;
  for (const [key, value] of Object.entries(patch)) {
    if (key === 'position' && value && typeof value === 'object') {
      state.position = { ...state.position, ...value };
    } else {
      state[key] = value;
    }
  }
}

function writeState() {
  if (!stateFile || !botStateEnabled) return;
  const now = new Date().toISOString();
  state.updatedAt = now;
  const payload = `${JSON.stringify({ ...state, position: { ...state.position }, updatedAt: now })}\n`;
  const tmp = `${stateFile}.${process.pid}.tmp`;
  try {
    fs.mkdirSync(path.dirname(stateFile), { recursive: true });
    fs.writeFileSync(tmp, payload, 'utf8');
    let lastErr = null;
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        fs.renameSync(tmp, stateFile);
        lastErr = null;
        break;
      } catch (err) {
        lastErr = err;
        sleepSync(10 * (attempt + 1));
      }
    }
    if (lastErr) throw lastErr;
    stateWriteFailures = 0;
  } catch (err) {
    stateWriteFailures++;
    if (stateWriteFailures <= 3) log(`state write failed: ${err && err.message ? err.message : err}`);
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // ignore
    }
  }
}

function stage(phase, patch = {}) {
  if (exitScheduled) return;
  applyState({ phase, ...patch });
  writeState();
  const extra = patch.queuePosition !== undefined && patch.queuePosition !== null ? ` queuePosition=${patch.queuePosition}` : '';
  const errorText = patch.lastError ? ` lastError=${patch.lastError}` : '';
  log(`phase=${phase}${extra}${errorText}`);
}

function later(ms, fn) {
  if (exitScheduled) return null;
  const delay = Math.max(0, Number(ms) || 0);
  const timer = setTimeout(() => {
    pendingTimers.delete(timer);
    if (exitScheduled) return;
    try {
      fn();
    } catch (err) {
      log(`timer callback error: ${err && err.message ? err.message : err}`);
    }
  }, delay);
  pendingTimers.add(timer);
  return timer;
}

function clearTimers() {
  for (const timer of pendingTimers) clearTimeout(timer);
  pendingTimers.clear();
  if (stateTimer) {
    clearInterval(stateTimer);
    stateTimer = null;
  }
}

/** Stop without touching the state file (crash / login failure paths). */
function scheduleCleanExit(code, delay) {
  if (exitScheduled) return;
  exitScheduled = true;
  clearTimers();
  setTimeout(() => {
    process.exit(code);
  }, Math.max(0, Number(delay) || 0));
}

/** Write disconnected state and exit 0 after a short flush delay. */
async function gracefulExit(reason, code = 0) {
  if (exitScheduled) return;
  exitScheduled = true;
  clearTimers();
  log(`graceful exit (${reason})`);
  applyState({
    phase: 'disconnected',
    connected: false,
    loggedIn: false,
    server: 'unknown',
    queuePosition: null,
    prompt: 'none',
    gameMode: 2,
    onlinePlayers: 0,
    lastError: null,
  });
  writeState();
  setTimeout(async () => {
    try {
      if (mcpServer) await Promise.race([mcpServer.close(), sleep(400)]);
    } catch {
      // ignore
    }
    process.exit(code);
  }, 100);
}

// Patches applied per phase.
const CONNECTING_PATCH = {
  connected: false,
  loggedIn: false,
  server: 'unknown',
  queuePosition: null,
  position: { ...LOGIN_POSITION },
  onlinePlayers: 0,
  prompt: 'none',
  quizQuestion: null,
  lastAnswer: null,
  lastError: null,
  gameMode: 2,
};
const LOGIN_PATCH = {
  connected: true,
  loggedIn: false,
  server: 'login',
  queuePosition: null,
  position: { ...LOGIN_POSITION },
  onlinePlayers: 3,
  prompt: 'login',
  quizQuestion: null,
  lastAnswer: null,
  lastError: null,
  gameMode: 2,
};
const REGISTER_PATCH = { ...LOGIN_PATCH, prompt: 'register' };
const LOGIN_SUCCESS_PATCH = { ...LOGIN_PATCH, loggedIn: true, prompt: 'none' };
const ENTERING_PATCH = { ...LOGIN_PATCH, loggedIn: true, prompt: 'compass' };
const QUEUE_PATCH = { ...LOGIN_PATCH, loggedIn: true, prompt: 'none', gameMode: 2 };
const MAIN_PATCH = {
  connected: true,
  loggedIn: true,
  server: 'main',
  queuePosition: null,
  position: { ...MAIN_POSITION },
  onlinePlayers: 42,
  prompt: 'none',
  quizQuestion: null,
  lastAnswer: null,
  lastError: null,
  gameMode: 0,
};

// ---------------------------------------------------------------------------
// Fake MCP tools
// ---------------------------------------------------------------------------

const STRING = { type: 'string' };
const NUMBER = { type: 'number' };
const INTEGER = { type: 'integer' };
const BOOLEAN = { type: 'boolean' };

function mccTool(name, description, properties = {}, required = []) {
  const inputSchema = { type: 'object', properties };
  if (required.length) inputSchema.required = required;
  return { name, description, inputSchema };
}

const TOOL_NAME_BLOCKS = ['DiamondOre', 'IronOre', 'Stone', 'OakLog'];

function buildFakeTools() {
  return [
    mccTool('mcc_session_status', 'Get current MCC session and feature status.'),
    mccTool('mcc_server_info', 'Get active MCC server connection info and current TPS.'),
    mccTool('mcc_player_state', 'Get current controlled player state.'),
    mccTool('mcc_player_stats', 'Get current controlled player stats, orientation, and location.'),
    mccTool('mcc_world_state', 'Get current world state, chunk loading progress, and last observed runtime time/weather values.'),
    mccTool('mcc_status_effects', 'Get active player status effects only.'),
    mccTool('mcc_players_list', 'List currently known online players.'),
    mccTool(
      'mcc_players_detailed',
      'List online players with UUID, latency, gamemode, and tracked coordinates when available.',
      { includeSelf: BOOLEAN, includeCoordinates: BOOLEAN },
    ),
    mccTool('mcc_player_nearby', 'Check if any player, or a specific player, is nearby.', {
      playerName: STRING,
      radius: NUMBER,
      includeSelf: BOOLEAN,
    }),
    mccTool(
      'mcc_player_locate',
      'Locate a tracked player entity by name and return exact coordinates when available.',
      { playerName: STRING, includeSelf: BOOLEAN },
      ['playerName'],
    ),
    mccTool('mcc_chat_history', 'Get recent chat/system lines seen by MCC.', {
      maxCount: INTEGER,
      includeJson: BOOLEAN,
    }),
    mccTool('mcc_recent_events', 'Get recent high-signal MCP runtime events after a given event ID.', {
      afterId: INTEGER,
      maxCount: INTEGER,
      typeFilter: STRING,
    }),
    // Deliberately capital `Text`: callers pass `text`; McpClient normalizes it.
    mccTool(
      'mcc_send_chat',
      'Send chat text or slash-command to the connected Minecraft server.',
      { Text: { type: 'string', description: 'Text to send to server chat.' } },
      ['Text'],
    ),
    mccTool(
      'mcc_move_to',
      'Request movement/pathing to a world coordinate and verify arrival.',
      {
        x: NUMBER,
        y: NUMBER,
        z: NUMBER,
        allowUnsafe: BOOLEAN,
        allowDirectTeleport: BOOLEAN,
        maxOffset: INTEGER,
        minOffset: INTEGER,
        timeoutMs: INTEGER,
      },
      ['x', 'y', 'z'],
    ),
    mccTool(
      'mcc_move_to_player',
      'Locate a tracked player entity, request movement/pathing, and verify arrival.',
      {
        playerName: STRING,
        allowUnsafe: BOOLEAN,
        allowDirectTeleport: BOOLEAN,
        maxOffset: INTEGER,
        minOffset: INTEGER,
        timeoutMs: INTEGER,
      },
      ['playerName'],
    ),
    mccTool('mcc_look_at', 'Rotate player view toward world coordinates.', { x: NUMBER, y: NUMBER, z: NUMBER }, ['x', 'y', 'z']),
    mccTool('mcc_look_angles', 'Rotate player view to explicit yaw and pitch angles.', { yaw: NUMBER, pitch: NUMBER }, ['yaw', 'pitch']),
    mccTool('mcc_look_direction', 'Rotate player view to a cardinal direction or straight up/down.', { direction: STRING }, ['direction']),
    mccTool(
      'mcc_dig_block',
      'Dig a block at target location.',
      { x: NUMBER, y: NUMBER, z: NUMBER, durationSeconds: NUMBER },
      ['x', 'y', 'z'],
    ),
    mccTool(
      'mcc_place_block',
      'Place the currently held block/item at a target block location.',
      { x: INTEGER, y: INTEGER, z: INTEGER, face: STRING, hand: STRING, lookAtBlock: BOOLEAN },
      ['x', 'y', 'z'],
    ),
    mccTool('mcc_use_item_on_block', 'Use currently held item on a target block location.', { x: NUMBER, y: NUMBER, z: NUMBER }, ['x', 'y', 'z']),
    mccTool('mcc_use_item_on_hand', 'Use the currently held item.'),
    mccTool('mcc_select_item', 'Select a hotbar item by item type without rearranging inventory contents.', {
      itemType: STRING,
      preferLowestSlot: BOOLEAN,
    }, ['itemType']),
    mccTool('mcc_change_hotbar_slot', 'Change active hotbar slot (1-9).', { slot: INTEGER }, ['slot']),
    mccTool('mcc_toggle_sneak', 'Explicitly enable or disable sneaking.', { enabled: BOOLEAN }, ['enabled']),
    mccTool('mcc_toggle_sprint', 'Explicitly send start or stop sprinting entity actions.', { enabled: BOOLEAN }, ['enabled']),
    mccTool('mcc_animation', 'Play a hand-swing animation with the selected hand.', { hand: STRING }),
    mccTool('mcc_respawn', 'Send the respawn packet when the controlled player is dead.'),
    mccTool('mcc_inventory_snapshot', 'Get a snapshot of one inventory.', { inventoryId: INTEGER }),
    mccTool(
      'mcc_inventory_search',
      'Search the player inventory and optionally open containers for items matching a query.',
      { query: STRING, maxCount: INTEGER, exactMatch: BOOLEAN, includeContainers: BOOLEAN },
      ['query'],
    ),
    mccTool('mcc_inventories_list', 'List currently open inventories and containers known to MCC.'),
    mccTool(
      'mcc_inventory_drop_item',
      'Drop an exact item count from an inventory by item type.',
      { itemType: STRING, count: INTEGER, inventoryId: INTEGER, preferStack: BOOLEAN },
      ['itemType', 'count'],
    ),
    mccTool(
      'mcc_container_open_at',
      'Open an interactable container block at world coordinates and wait for the container inventory to appear.',
      { x: INTEGER, y: INTEGER, z: INTEGER, timeoutMs: INTEGER, closeCurrent: BOOLEAN },
      ['x', 'y', 'z'],
    ),
    mccTool('mcc_container_close', 'Close an open non-player container.', { inventoryId: INTEGER, timeoutMs: INTEGER }),
    mccTool(
      'mcc_inventory_window_action',
      'Perform a window action on an inventory slot.',
      { inventoryId: INTEGER, slotId: INTEGER, actionType: STRING },
      ['inventoryId', 'slotId', 'actionType'],
    ),
    mccTool(
      'mcc_container_deposit_item',
      'Move an exact item count from the player inventory into an open container and verify the transfer.',
      { itemType: STRING, count: INTEGER, inventoryId: INTEGER, preferLargestStack: BOOLEAN },
      ['itemType', 'count'],
    ),
    mccTool(
      'mcc_container_withdraw_item',
      'Move an exact item count from an open container into the player inventory and verify the transfer.',
      { itemType: STRING, count: INTEGER, inventoryId: INTEGER, preferLargestStack: BOOLEAN },
      ['itemType', 'count'],
    ),
    mccTool('mcc_entities_list', 'List tracked entities with optional type and radius filtering.', {
      maxCount: INTEGER,
      typeFilter: STRING,
      radius: NUMBER,
    }),
    mccTool('mcc_entities_query', 'Query tracked entities.', { maxCount: INTEGER }),
    mccTool(
      'mcc_entity_nearest',
      'Return the nearest tracked entity matching the requested filters.',
      { typeFilter: STRING, nameFilter: STRING, radius: NUMBER, includePlayers: BOOLEAN },
    ),
    mccTool('mcc_entity_attack', 'Attack a tracked entity explicitly.', { entityId: INTEGER }, ['entityId']),
    mccTool(
      'mcc_entity_interact',
      'Interact with a tracked entity.',
      { entityId: INTEGER, interaction: STRING, hand: STRING },
      ['entityId'],
    ),
    mccTool(
      'mcc_entity_info',
      'Get detailed info for one tracked entity.',
      { entityId: INTEGER, includeMetadata: BOOLEAN, includeEquipment: BOOLEAN, includeEffects: BOOLEAN },
      ['entityId'],
    ),
    mccTool('mcc_blocks_find', 'Find nearby blocks by block name/type query or block ID.', {
      query: STRING,
      radius: INTEGER,
      maxCount: INTEGER,
      exactMatch: BOOLEAN,
    }),
    mccTool('mcc_block_scan', 'Scan nearby blocks around player location.', {
      radius: INTEGER,
      maxCount: INTEGER,
      materialFilter: STRING,
    }),
    mccTool('mcc_world_block_at', 'Get block information at world coordinates.', { x: INTEGER, y: INTEGER, z: INTEGER }, ['x', 'y', 'z']),
    mccTool('mcc_raycast_block', 'Raycast from the player\'s current view and return the first non-air block hit.', {
      maxDistance: NUMBER,
      includeNeighbors: BOOLEAN,
    }),
    mccTool('mcc_items_list', 'List nearby dropped item entities with optional item type filtering.', {
      itemType: STRING,
      radius: NUMBER,
      maxCount: INTEGER,
    }),
    mccTool(
      'mcc_items_pickup',
      'Move to and pick up nearby dropped items of a given item type.',
      { itemType: STRING, radius: NUMBER, maxItems: INTEGER, allowUnsafe: BOOLEAN, timeoutMs: INTEGER },
      ['itemType'],
    ),
    mccTool(
      'mcc_path_preview',
      'Compute a path preview to a target world coordinate without moving there.',
      {
        x: NUMBER,
        y: NUMBER,
        z: NUMBER,
        allowUnsafe: BOOLEAN,
        maxOffset: INTEGER,
        minOffset: INTEGER,
        timeoutMs: INTEGER,
        maxWaypoints: INTEGER,
      },
      ['x', 'y', 'z'],
    ),
    mccTool(
      'mcc_can_reach_position',
      'Check whether MCC can currently path to a world coordinate without moving there.',
      { x: NUMBER, y: NUMBER, z: NUMBER, allowUnsafe: BOOLEAN, maxOffset: INTEGER, minOffset: INTEGER, timeoutMs: INTEGER },
      ['x', 'y', 'z'],
    ),
    mccTool('mcc_loaded_bots', 'List currently loaded MCC bots and scripts.'),
    mccTool('mcc_internal_commands_list', 'List available MCC internal commands with usage and description.'),
    mccTool('mcc_materials_list', 'List known MCC material names with optional filtering.', { filter: STRING, maxCount: INTEGER }),
    mccTool('mcc_block_types_list', 'List known MCC block type names with optional filtering.', { filter: STRING, maxCount: INTEGER }),
    mccTool('mcc_entity_types_list', 'List known MCC entity type names with optional filtering.', { filter: STRING, maxCount: INTEGER }),
    mccTool('mcc_run_internal_command', 'Run an internal MCC command.', { command: STRING }, ['command']),
    mccTool('mcc_disconnect', 'Disconnect MCC from the current server without quitting the process.'),
    mccTool('mcc_quit_client', 'Quit MCC client process cleanly.'),
  ];
}

function ok(data = null, message = null) {
  return { success: true, errorCode: null, message, data };
}

function fail(errorCode, message = null, data = null) {
  return { success: false, errorCode, message, data };
}

function findArg(args, names) {
  if (!args || typeof args !== 'object') return undefined;
  for (const name of names) {
    if (Object.prototype.hasOwnProperty.call(args, name)) return args[name];
  }
  const lower = new Map(Object.keys(args).map((key) => [key.toLowerCase(), key]));
  for (const name of names) {
    const key = lower.get(name.toLowerCase());
    if (key !== undefined) return args[key];
  }
  return undefined;
}

function argString(args, ...names) {
  const value = findArg(args, names);
  if (value === undefined || value === null) return undefined;
  return typeof value === 'string' ? value : String(value);
}

function argNumber(args, ...names) {
  const value = findArg(args, names);
  if (value === undefined || value === null || value === '') return undefined;
  const number = Number(value);
  return Number.isFinite(number) ? number : undefined;
}

function argBoolean(args, ...names) {
  const value = findArg(args, names);
  if (typeof value === 'boolean') return value;
  if (value === 'true') return true;
  if (value === 'false') return false;
  return undefined;
}

function location() {
  return { x: fake.position.x, y: fake.position.y, z: fake.position.z };
}

function currentBlocks() {
  const px = Math.floor(fake.position.x);
  const py = Math.floor(fake.position.y);
  const pz = Math.floor(fake.position.z);
  const defs = [
    { dx: 2, dy: -1, dz: 2, material: 'DiamondOre', typeLabel: 'Diamond Ore', blockId: 129, blockMeta: 0, stateId: 129 },
    { dx: -2, dy: -1, dz: -3, material: 'Stone', typeLabel: 'Stone', blockId: 1, blockMeta: 0, stateId: 1 },
    { dx: 3, dy: 0, dz: -1, material: 'OakLog', typeLabel: 'Oak Log', blockId: 17, blockMeta: 0, stateId: 17 },
    { dx: -3, dy: -1, dz: 2, material: 'IronOre', typeLabel: 'Iron Ore', blockId: 15, blockMeta: 0, stateId: 15 },
  ];
  return defs
    .map((def) => {
      const x = px + def.dx;
      const y = py + def.dy;
      const z = pz + def.dz;
      if (dugBlocks.has(`${x},${y},${z}`)) return null;
      return {
        x,
        y,
        z,
        material: def.material,
        typeLabel: def.typeLabel,
        blockId: def.blockId,
        blockMeta: def.blockMeta,
        stateId: def.stateId,
        properties: {},
        distance: Math.hypot(x + 0.5 - fake.position.x, y + 0.5 - fake.position.y, z + 0.5 - fake.position.z),
      };
    })
    .filter(Boolean)
    .sort((a, b) => a.distance - b.distance);
}

function normalizeBlockQuery(value) {
  return String(value ?? '')
    .toLowerCase()
    .replace(/[_\s-]/g, '');
}

function applyPosition(x, y, z) {
  fake.position = { ...fake.position, x, y, z };
  state.position = { ...state.position, x, y, z, dimension: fake.position.dimension };
  // The state ticker will rewrite it anyway; write now so an immediate observe
  // after the move sees the new position.
  writeState();
}

function inventorySnapshot() {
  return {
    id: 0,
    type: 'PlayerInventory',
    title: '',
    slotCount: 46,
    slots: inventoryItems.map((item) => ({ ...item })),
    cursor: null,
  };
}

function searchInventory(query, exactMatch, maxCount) {
  const raw = String(query ?? '').trim();
  const needle = raw.toLowerCase();
  const matches = [];
  for (const item of inventoryItems) {
    const type = item.type.toLowerCase();
    const matched = exactMatch ? type === needle : needle === '' || type.includes(needle);
    if (!matched) continue;
    matches.push({
      inventoryId: 0,
      inventoryType: 'PlayerInventory',
      inventoryTitle: '',
      slot: item.slot,
      itemType: item.type,
      typeLabel: item.type,
      count: item.count,
      isPlayerInventory: true,
      hotbarSlot: item.slot >= 36 && item.slot <= 44 ? item.slot - 35 : null,
    });
    if (matches.length >= Math.max(1, maxCount)) break;
  }
  return matches;
}

/**
 * Handle one tools/call. Returns a MccMcpResult-like object (wrapped by the
 * fake MCP server into content:[{type:'text', text: JSON.stringify(...)}]).
 */
async function handleToolCall(name, rawArgs) {
  const args = rawArgs && typeof rawArgs === 'object' ? rawArgs : {};
  switch (name) {
    case 'mcc_session_status':
      return ok({
        host: serverHost,
        port: serverPort,
        username: account,
        protocolVersion: '1.21.11',
        terrainEnabled: true,
        inventoryEnabled: true,
        entityEnabled: true,
        location: location(),
      });

    case 'mcc_server_info':
      return ok({ host: serverHost, port: serverPort, tps: 20 });

    case 'mcc_player_state':
      // Mirrors the real C# GetPlayerState payload (note: no `food` field; the
      // runner reports food as null).
      return ok({
        nickname: account,
        username: account,
        health: fake.health,
        saturation: fake.saturation,
        gamemode: fake.gameMode,
        currentSlot: fake.currentSlot,
        yaw: fake.yaw,
        pitch: fake.pitch,
        location: location(),
        effects: [],
      });

    case 'mcc_player_stats':
      return ok({
        username: account,
        health: fake.health,
        saturation: fake.saturation,
        level: 0,
        totalExperience: 0,
        gamemode: fake.gameMode,
        playerEntityId: 1,
        currentSlot: fake.currentSlot,
        yaw: fake.yaw,
        pitch: fake.pitch,
        location: location(),
        tps: 20,
      });

    case 'mcc_world_state':
      return ok({
        host: serverHost,
        port: serverPort,
        username: account,
        protocol: 769,
        protocolVersion: '1.21.11',
        terrainEnabled: true,
        inventoryEnabled: true,
        entityEnabled: true,
        entityHandlingEnabled: true,
        location: location(),
        tps: 20,
        dimension: fake.position.dimension,
        dimensionDetails: {
          name: fake.position.dimension,
          minY: -64,
          maxY: 319,
          height: 384,
          logicalHeight: 384,
          coordinateScale: 1,
          hasSkylight: true,
          hasCeiling: false,
          fixedTime: null,
        },
        loadedChunkCount: 9,
        pendingChunkCount: 0,
        totalChunkCount: 9,
        loadRatio: 1,
        worldAge: 1234,
        timeOfDay: 6000,
        rainLevel: 0,
        thunderLevel: 0,
      });

    case 'mcc_status_effects':
      return ok({ count: 0, effects: [] });

    case 'mcc_players_list':
      return ok({ players: [] });

    case 'mcc_players_detailed':
      return ok({
        includeSelf: argBoolean(args, 'includeSelf') ?? false,
        includeCoordinates: argBoolean(args, 'includeCoordinates') ?? true,
        count: 0,
        players: [],
      });

    case 'mcc_player_nearby':
      return ok({
        radius: argNumber(args, 'radius') ?? 32,
        playerName: argString(args, 'playerName') ?? null,
        includeSelf: argBoolean(args, 'includeSelf') ?? false,
        anyNearby: false,
        count: 0,
        players: [],
      });

    case 'mcc_player_locate':
      return fail('invalid_state', 'No tracked player matching the request');

    case 'mcc_chat_history': {
      const maxCount = Math.max(1, Math.min(500, Math.trunc(argNumber(args, 'maxCount') ?? 50)));
      const entries = fake.chat.slice(-maxCount).map((entry) => ({ ...entry }));
      return ok({ count: entries.length, entries });
    }

    case 'mcc_recent_events': {
      const afterId = Math.trunc(argNumber(args, 'afterId') ?? 0);
      return ok({ afterId, latestId: 0, count: 0, events: [] });
    }

    case 'mcc_send_chat': {
      // Accepts `Text` (the schema name) and `text` (callers).
      const text = argString(args, 'Text', 'text');
      if (text === undefined || !text.trim()) return fail('invalid_args', 'Chat text is required');
      const normalized = text.trim();
      fake.chat.push({
        timestampUtc: new Date().toISOString(),
        kind: 'chat',
        text: `<${account}> ${normalized}`,
        sender: account,
        message: normalized,
      });
      if (fake.chat.length > 200) fake.chat.splice(0, fake.chat.length - 200);
      log(`chat -> ${normalized}`);
      return ok(null);
    }

    case 'mcc_move_to': {
      const x = argNumber(args, 'x');
      const y = argNumber(args, 'y');
      const z = argNumber(args, 'z');
      if (x === undefined || y === undefined || z === undefined) {
        return fail('invalid_args', 'x, y and z are required');
      }
      const timeoutMs = Math.max(0, Math.trunc(argNumber(args, 'timeoutMs') ?? 0));
      const waitMs = Math.min(timeoutMs, 300);
      if (waitMs > 0) await sleep(waitMs);
      if (exitScheduled) return fail('invalid_state', 'Disconnected');
      const start = location();
      applyPosition(x, y, z);
      return ok({
        pathFound: true,
        arrived: true,
        tolerance: 0.5,
        verifyWaitMs: 0,
        target: { x, y, z },
        position: { x, y, z },
        startLocation: start,
        finalLocation: { x, y, z },
        finalDistance: 0,
        distanceMoved: Math.hypot(x - start.x, y - start.y, z - start.z),
        allowUnsafe: argBoolean(args, 'allowUnsafe') ?? false,
        allowDirectTeleport: argBoolean(args, 'allowDirectTeleport') ?? false,
        maxOffset: Math.trunc(argNumber(args, 'maxOffset') ?? 0),
        minOffset: Math.trunc(argNumber(args, 'minOffset') ?? 0),
        timeoutMs,
      });
    }

    case 'mcc_move_to_player':
      return fail('invalid_state', 'No tracked player matching the request');

    case 'mcc_look_at': {
      const x = argNumber(args, 'x');
      const y = argNumber(args, 'y');
      const z = argNumber(args, 'z');
      if (x === undefined || y === undefined || z === undefined) return fail('invalid_args', 'x, y and z are required');
      const dx = x - fake.position.x;
      const dy = y - fake.position.y;
      const dz = z - fake.position.z;
      fake.yaw = (((Math.atan2(dz, dx) * 180) / Math.PI - 90 + 360) % 360 + 360) % 360;
      fake.pitch = -((Math.atan2(dy, Math.max(Math.hypot(dx, dz), 1e-9)) * 180) / Math.PI);
      return ok({ success: true, yaw: fake.yaw, pitch: fake.pitch, location: location(), target: { x, y, z } });
    }

    case 'mcc_look_angles': {
      const yaw = argNumber(args, 'yaw');
      const pitch = argNumber(args, 'pitch');
      if (yaw === undefined || pitch === undefined) return fail('invalid_args', 'yaw and pitch are required');
      fake.yaw = yaw;
      fake.pitch = pitch;
      return ok({ success: true, yaw, pitch, location: location() });
    }

    case 'mcc_look_direction': {
      const direction = String(argString(args, 'direction') ?? '').trim().toLowerCase();
      const angles = {
        north: [180, 0],
        south: [0, 0],
        east: [-90, 0],
        west: [90, 0],
        up: [0, -90],
        down: [0, 90],
      };
      const pair = angles[direction];
      if (!pair) return fail('invalid_args', `Unknown direction: ${direction}`);
      fake.yaw = pair[0];
      fake.pitch = pair[1];
      return ok({ success: true, direction, yaw: fake.yaw, pitch: fake.pitch, location: location() });
    }

    case 'mcc_dig_block': {
      const x = argNumber(args, 'x');
      const y = argNumber(args, 'y');
      const z = argNumber(args, 'z');
      if (x === undefined || y === undefined || z === undefined) return fail('invalid_args', 'x, y and z are required');
      const durationSeconds = Math.max(0, argNumber(args, 'durationSeconds') ?? 0);
      const waitMs = Math.min(Math.round(durationSeconds * 1000), 300);
      if (waitMs > 0) await sleep(waitMs);
      const allBlocks = currentBlocks();
      const before =
        allBlocks.find((block) => block.x === Math.floor(x) && block.y === Math.floor(y) && block.z === Math.floor(z)) || {
          x: Math.floor(x),
          y: Math.floor(y),
          z: Math.floor(z),
          material: 'Stone',
          typeLabel: 'Stone',
          blockId: 1,
          blockMeta: 0,
          stateId: 1,
          properties: {},
          distance: 0,
        };
      dugBlocks.add(`${before.x},${before.y},${before.z}`);
      const after = { type: 'Air', typeLabel: 'Air', blockId: 0, blockMeta: 0, stateId: 0 };
      return ok({
        success: true,
        target: { x: before.x, y: before.y, z: before.z },
        beforeBlock: {
          type: before.material,
          typeLabel: before.typeLabel,
          blockId: before.blockId,
          blockMeta: before.blockMeta,
          stateId: before.stateId,
        },
        afterBlock: after,
        commandAccepted: true,
        changed: true,
        destroyed: true,
        attempts: 1,
        attemptedDurationsSeconds: [durationSeconds || 0.2],
        distance: before.distance || Math.hypot(before.x + 0.5 - fake.position.x, before.y + 0.5 - fake.position.y, before.z + 0.5 - fake.position.z),
        playerLocation: location(),
      });
    }

    case 'mcc_place_block': {
      const x = Math.trunc(argNumber(args, 'x') ?? 0);
      const y = Math.trunc(argNumber(args, 'y') ?? 0);
      const z = Math.trunc(argNumber(args, 'z') ?? 0);
      return ok({
        success: true,
        x,
        y,
        z,
        face: argString(args, 'face') ?? 'Up',
        hand: argString(args, 'hand') ?? 'MainHand',
        lookAtBlock: argBoolean(args, 'lookAtBlock') ?? false,
      });
    }

    case 'mcc_use_item_on_block': {
      const x = argNumber(args, 'x');
      const y = argNumber(args, 'y');
      const z = argNumber(args, 'z');
      if (x === undefined || y === undefined || z === undefined) return fail('invalid_args', 'x, y and z are required');
      return ok({ success: true, x, y, z });
    }

    case 'mcc_use_item_on_hand':
      return ok({ success: true });

    case 'mcc_select_item': {
      const itemType = argString(args, 'itemType', 'item_type');
      if (!itemType) return fail('invalid_args', 'itemType is required');
      const wanted = itemType.trim().toLowerCase();
      const item = inventoryItems.find((entry) => entry.type.toLowerCase() === wanted);
      if (!item) return fail('invalid_state', `Item ${itemType} was not found in the player inventory`);
      if (item.slot < 36 || item.slot > 44) {
        return fail('invalid_state', `Item ${item.type} is not in the hotbar (slot ${item.slot})`);
      }
      const hotbarSlot = item.slot - 35;
      fake.currentSlot = hotbarSlot;
      return ok({ success: true, itemType: item.type, inventorySlot: item.slot, selectedSlot: hotbarSlot, count: item.count });
    }

    case 'mcc_change_hotbar_slot': {
      const slot = argNumber(args, 'slot');
      if (slot === undefined || !Number.isInteger(slot) || slot < 1 || slot > 9) return fail('invalid_args', 'slot must be 1-9');
      fake.currentSlot = slot;
      return ok({ success: true, slot });
    }

    case 'mcc_toggle_sneak': {
      const enabled = argBoolean(args, 'enabled');
      if (enabled === undefined) return fail('invalid_args', 'enabled is required');
      fake.sneaking = enabled;
      return ok({ success: true, enabled });
    }

    case 'mcc_toggle_sprint': {
      const enabled = argBoolean(args, 'enabled');
      if (enabled === undefined) return fail('invalid_args', 'enabled is required');
      fake.sprinting = enabled;
      return ok({ success: true, enabled });
    }

    case 'mcc_animation': {
      const hand = argString(args, 'hand') ?? 'MainHand';
      return ok({ success: true, hand });
    }

    case 'mcc_respawn':
      return ok({ success: true });

    case 'mcc_inventory_snapshot': {
      const inventoryId = Math.trunc(argNumber(args, 'inventoryId') ?? 0);
      if (inventoryId !== 0) return fail('invalid_state', `Inventory ${inventoryId} is not open`);
      return ok(inventorySnapshot());
    }

    case 'mcc_inventory_search': {
      const query = argString(args, 'query') ?? '';
      const exactMatch = argBoolean(args, 'exactMatch') ?? false;
      const includeContainers = argBoolean(args, 'includeContainers') ?? true;
      const maxCount = Math.max(1, Math.min(500, Math.trunc(argNumber(args, 'maxCount') ?? 100)));
      const matches = searchInventory(query, exactMatch, maxCount);
      return ok({ query, exactMatch, includeContainers, count: matches.length, matches });
    }

    case 'mcc_inventories_list':
      return ok({
        count: 1,
        inventories: [
          {
            id: 0,
            type: 'PlayerInventory',
            title: '',
            slotCount: 46,
            nonEmptySlots: inventoryItems.length,
            active: true,
          },
        ],
      });

    case 'mcc_inventory_drop_item': {
      const itemType = argString(args, 'itemType');
      if (!itemType) return fail('invalid_args', 'itemType is required');
      let count = Math.max(1, Math.trunc(argNumber(args, 'count') ?? 1));
      const wanted = itemType.trim().toLowerCase();
      let dropped = 0;
      for (const item of inventoryItems) {
        if (item.type.toLowerCase() !== wanted || count <= 0) continue;
        const take = Math.min(item.count, count);
        item.count -= take;
        count -= take;
        dropped += take;
      }
      for (let i = inventoryItems.length - 1; i >= 0; i--) if (inventoryItems[i].count <= 0) inventoryItems.splice(i, 1);
      if (dropped === 0) return fail('invalid_state', `Item ${itemType} was not found in the player inventory`);
      return ok({ success: true, itemType: itemType.trim(), count: dropped, dropped });
    }

    case 'mcc_container_open_at': {
      const x = Math.trunc(argNumber(args, 'x') ?? 0);
      const y = Math.trunc(argNumber(args, 'y') ?? 0);
      const z = Math.trunc(argNumber(args, 'z') ?? 0);
      return ok({
        success: true,
        opened: true,
        inventoryId: 1,
        type: 'Chest',
        title: 'Chest',
        slotCount: 27,
        location: { x, y, z },
      });
    }

    case 'mcc_container_close': {
      const inventoryId = Math.trunc(argNumber(args, 'inventoryId') ?? -1);
      return ok({ success: true, closed: true, inventoryId });
    }

    case 'mcc_inventory_window_action': {
      const inventoryId = Math.trunc(argNumber(args, 'inventoryId') ?? 0);
      const slotId = Math.trunc(argNumber(args, 'slotId') ?? 0);
      const actionType = argString(args, 'actionType') ?? 'LeftClick';
      return ok({ success: true, inventoryId, slotId, actionType });
    }

    case 'mcc_container_deposit_item':
    case 'mcc_container_withdraw_item': {
      const itemType = argString(args, 'itemType');
      if (!itemType) return fail('invalid_args', 'itemType is required');
      const count = Math.max(1, Math.trunc(argNumber(args, 'count') ?? 1));
      const inventoryId = Math.trunc(argNumber(args, 'inventoryId') ?? 0);
      return ok({ success: true, itemType: itemType.trim(), count, moved: count, inventoryId });
    }

    case 'mcc_entities_list':
      return ok({ totalTracked: 0, count: 0, entities: [] });

    case 'mcc_entities_query':
      return ok({ count: 0, entities: [] });

    case 'mcc_entity_nearest':
      return fail('invalid_state', 'No matching tracked entity found');

    case 'mcc_entity_attack': {
      const entityId = Math.trunc(argNumber(args, 'entityId') ?? 0);
      return ok({ success: true, entityId, interaction: 'Attack' });
    }

    case 'mcc_entity_interact': {
      const entityId = Math.trunc(argNumber(args, 'entityId') ?? 0);
      return ok({
        success: true,
        entityId,
        interaction: argString(args, 'interaction') ?? 'Interact',
        hand: argString(args, 'hand') ?? 'MainHand',
      });
    }

    case 'mcc_entity_info': {
      const entityId = Math.trunc(argNumber(args, 'entityId') ?? 0);
      return fail('invalid_state', 'Entity not found', { entityId });
    }

    case 'mcc_blocks_find': {
      const query = argString(args, 'query') ?? null;
      const exactMatch = argBoolean(args, 'exactMatch') ?? false;
      const radius = Math.max(1, Math.trunc(argNumber(args, 'radius') ?? 6));
      const maxCount = Math.max(1, Math.min(5000, Math.trunc(argNumber(args, 'maxCount') ?? 200)));
      let blocks = currentBlocks();
      if (query && query.trim()) {
        const needle = normalizeBlockQuery(query);
        const matched = blocks.filter((block) => {
          const material = normalizeBlockQuery(block.material);
          const label = normalizeBlockQuery(block.typeLabel);
          if (exactMatch) return material === needle || label === needle;
          return material.includes(needle) || label.includes(needle) || needle.includes(material);
        });
        // A query that matches nothing falls back to the base blocks so a
        // "mine <block>" integration test still has something to dig.
        if (matched.length) blocks = matched;
      }
      blocks = blocks.slice(0, maxCount);
      return ok({
        center: { x: Math.floor(fake.position.x), y: Math.floor(fake.position.y), z: Math.floor(fake.position.z) },
        radius,
        query,
        exactMatch,
        count: blocks.length,
        blocks,
      });
    }

    case 'mcc_block_scan': {
      const radius = Math.max(1, Math.trunc(argNumber(args, 'radius') ?? 3));
      const maxCount = Math.max(1, Math.trunc(argNumber(args, 'maxCount') ?? 200));
      const blocks = currentBlocks().slice(0, maxCount);
      return ok({
        center: { x: Math.floor(fake.position.x), y: Math.floor(fake.position.y), z: Math.floor(fake.position.z) },
        radius,
        count: blocks.length,
        blocks,
      });
    }

    case 'mcc_world_block_at': {
      const x = Math.trunc(argNumber(args, 'x') ?? 0);
      const y = Math.trunc(argNumber(args, 'y') ?? 0);
      const z = Math.trunc(argNumber(args, 'z') ?? 0);
      const block = currentBlocks().find((entry) => entry.x === x && entry.y === y && entry.z === z);
      return ok({
        x,
        y,
        z,
        block: block
          ? { type: block.material, typeLabel: block.typeLabel, blockId: block.blockId, blockMeta: block.blockMeta, stateId: block.stateId }
          : { type: 'Air', typeLabel: 'Air', blockId: 0, blockMeta: 0, stateId: 0 },
      });
    }

    case 'mcc_raycast_block': {
      const maxDistance = argNumber(args, 'maxDistance') ?? 8;
      const includeNeighbors = argBoolean(args, 'includeNeighbors') ?? false;
      const lookX = Math.floor(fake.position.x) + Math.max(1, Math.min(3, Math.round(maxDistance)));
      const lookY = Math.floor(fake.position.y);
      const lookZ = Math.floor(fake.position.z);
      return ok({
        hit: true,
        maxDistance,
        playerLocation: location(),
        eyeLocation: { x: fake.position.x, y: fake.position.y + 1.62, z: fake.position.z },
        location: { x: lookX, y: lookY, z: lookZ },
        block: { type: 'Stone', typeLabel: 'Stone', blockId: 1, blockMeta: 0, stateId: 1 },
        distance: Math.abs(lookX - fake.position.x),
        eyeDistance: Math.abs(lookX - fake.position.x),
        neighbors: includeNeighbors ? [] : null,
      });
    }

    case 'mcc_items_list':
      return ok({
        itemType: argString(args, 'itemType') ?? null,
        radius: argNumber(args, 'radius') ?? 32,
        count: 0,
        items: [],
      });

    case 'mcc_items_pickup': {
      const itemType = argString(args, 'itemType');
      if (!itemType) return fail('invalid_args', 'itemType is required');
      return ok({
        itemType: itemType.trim(),
        radius: argNumber(args, 'radius') ?? 32,
        maxItems: Math.trunc(argNumber(args, 'maxItems') ?? 20),
        allowUnsafe: argBoolean(args, 'allowUnsafe') ?? false,
        timeoutMs: Math.trunc(argNumber(args, 'timeoutMs') ?? 0),
        attempted: 1,
        successfulPickups: 1,
        collectedCount: 1,
        initialInventoryCount: 0,
        finalInventoryCount: 1,
        remainingNearby: 0,
        attempts: [],
      });
    }

    case 'mcc_path_preview': {
      const x = argNumber(args, 'x') ?? fake.position.x;
      const y = argNumber(args, 'y') ?? fake.position.y;
      const z = argNumber(args, 'z') ?? fake.position.z;
      return ok({
        pathFound: true,
        exactReachable: true,
        target: { x, y, z },
        startLocation: location(),
        finalWaypoint: { x, y, z },
        finalDistance: 0,
        waypointCount: 1,
        truncated: false,
        waypoints: [location(), { x, y, z }],
        allowUnsafe: argBoolean(args, 'allowUnsafe') ?? false,
        maxOffset: Math.trunc(argNumber(args, 'maxOffset') ?? 0),
        minOffset: Math.trunc(argNumber(args, 'minOffset') ?? 0),
        timeoutMs: Math.trunc(argNumber(args, 'timeoutMs') ?? 0),
      });
    }

    case 'mcc_can_reach_position': {
      const x = argNumber(args, 'x') ?? fake.position.x;
      const y = argNumber(args, 'y') ?? fake.position.y;
      const z = argNumber(args, 'z') ?? fake.position.z;
      return ok({
        reachable: true,
        exactReachable: true,
        target: { x, y, z },
        startLocation: location(),
        finalWaypoint: { x, y, z },
        finalDistance: 0,
        waypointCount: 1,
        allowUnsafe: argBoolean(args, 'allowUnsafe') ?? false,
        maxOffset: Math.trunc(argNumber(args, 'maxOffset') ?? 0),
        minOffset: Math.trunc(argNumber(args, 'minOffset') ?? 0),
        timeoutMs: Math.trunc(argNumber(args, 'timeoutMs') ?? 0),
      });
    }

    case 'mcc_loaded_bots':
      return ok({
        count: 1,
        bots: [{ name: 'Ai2b2t', fullTypeName: 'MinecraftClient.ChatBots.Ai2b2t', isScript: false }],
      });

    case 'mcc_internal_commands_list':
      return ok({
        count: 2,
        commands: [
          { name: 'quit', usage: 'quit', description: 'Quit MCC' },
          { name: 'help', usage: 'help', description: 'Show help' },
        ],
      });

    case 'mcc_materials_list': {
      const names = [...new Set([...TOOL_NAME_BLOCKS, 'Diamond', 'Stone', 'Air', 'Dirt'])];
      const filter = (argString(args, 'filter') ?? '').trim().toLowerCase();
      const materials = names
        .filter((entry) => !filter || entry.toLowerCase().includes(filter))
        .map((entry) => ({ name: entry, typeLabel: entry }));
      return ok({ total: names.length, count: materials.length, filter: filter || null, materials });
    }

    case 'mcc_block_types_list': {
      const names = [...new Set([...TOOL_NAME_BLOCKS, 'Diamond', 'Stone', 'Dirt'])];
      const filter = (argString(args, 'filter') ?? '').trim().toLowerCase();
      const blockTypes = names
        .filter((entry) => !filter || entry.toLowerCase().includes(filter))
        .map((entry) => ({ name: entry, typeLabel: entry }));
      return ok({ total: names.length, count: blockTypes.length, filter: filter || null, blockTypes });
    }

    case 'mcc_entity_types_list': {
      const names = ['Player', 'Zombie', 'Skeleton', 'Item', 'Pig'];
      const filter = (argString(args, 'filter') ?? '').trim().toLowerCase();
      const entityTypes = names
        .filter((entry) => !filter || entry.toLowerCase().includes(filter))
        .map((entry) => ({ name: entry, typeLabel: entry }));
      return ok({ total: names.length, count: entityTypes.length, filter: filter || null, entityTypes });
    }

    case 'mcc_run_internal_command': {
      const command = argString(args, 'command');
      if (command === undefined || !command.trim()) return fail('invalid_args', 'command is required');
      const normalized = command.trim();
      if (normalized === 'quit' || normalized === 'exit') {
        setImmediate(() => {
          void gracefulExit('mcp:mcc_run_internal_command', 0);
        });
        return ok({ success: true, command: normalized });
      }
      return ok({ success: true, command: normalized });
    }

    case 'mcc_disconnect':
      setImmediate(() => {
        void gracefulExit('mcp:mcc_disconnect', 0);
      });
      return ok({ disconnecting: true });

    case 'mcc_quit_client':
      setImmediate(() => {
        void gracefulExit('mcp:mcc_quit_client', 0);
      });
      return ok({ quitting: true });

    default:
      return fail('unknown_tool', `Unknown MCC tool: ${name}`);
  }
}

// ---------------------------------------------------------------------------
// MCP server lifecycle
// ---------------------------------------------------------------------------

async function startMcpMaybe() {
  if (scenario === 'no_mcp') {
    log('MCP server disabled by scenario=no_mcp');
    return;
  }
  if (!mcpEnabled) {
    log('MCP server disabled in config ([ChatBot.McpServer] Enabled = false)');
    return;
  }
  if (mcpServer) return;

  const token = process.env[authTokenEnvVar] || '';
  if (requireAuthToken && !token) {
    log(`MCP server skipped: env ${authTokenEnvVar} is empty (auth token required)`);
    return;
  }
  if (!Number.isInteger(mcpPort) || mcpPort < 1 || mcpPort > 65535) {
    log(`MCP server skipped: invalid port ${mcpPort}`);
    return;
  }

  const mode = String(process.env.FAKE_MCC_MCP_MODE || 'sse').trim().toLowerCase() === 'json' ? 'json' : 'sse';
  try {
    mcpServer = await createFakeMcpServer({
      port: mcpPort,
      host: bindHost,
      path: route,
      token,
      responseMode: mode,
      handler: handleToolCall,
      tools: buildFakeTools(),
      log: (message) => log(message),
    });
    log(`MCP server listening at ${mcpServer.url} (mode=${mode})`);
  } catch (err) {
    mcpServer = null;
    log(`MCP server failed to start on ${bindHost}:${mcpPort}: ${err && err.message ? err.message : err}`);
  }
}

// ---------------------------------------------------------------------------
// Scenario timelines
// ---------------------------------------------------------------------------

async function enterMain() {
  if (exitScheduled) return;
  try {
    await startMcpMaybe();
  } catch (err) {
    log(`MCP start error: ${err && err.message ? err.message : err}`);
  }
  if (exitScheduled) return;
  fake.position = { ...MAIN_POSITION };
  applyState({ ...MAIN_PATCH, position: { ...MAIN_POSITION } });
  state.phase = 'main';
  writeState();
  log('phase=main');
  if (scenario === 'crash_after_main') {
    log(`crash_after_main: exiting with code 1 after ${mainMs} ms without writing an error state`);
    scheduleCleanExit(1, mainMs);
  }
}

/**
 * Schedule connecting -> login -> register -> login_success -> entering and
 * return the time (ms from now) when queue/main should start.
 */
function scheduleLoginPhases({ slow = false } = {}) {
  stage('connecting', { ...CONNECTING_PATCH });
  const loginAt = stepMs;
  const registerAt = loginAt + (slow ? slowLoginMs : stepMs);
  const loginSuccessAt = registerAt + stepMs;
  const enteringAt = loginSuccessAt + stepMs;
  const doneAt = enteringAt + stepMs;

  later(loginAt, () => stage('login', { ...LOGIN_PATCH }));
  later(registerAt, () => stage('register', { ...REGISTER_PATCH }));
  later(loginSuccessAt, () => stage('login_success', { ...LOGIN_SUCCESS_PATCH }));
  later(enteringAt, () => stage('entering', { ...ENTERING_PATCH }));
  return doneAt;
}

function runScenario() {
  if (scenario === 'fail_login' || scenario === 'bot_limited') {
    const lastError = scenario === 'fail_login' ? '登录失败' : '您被检测为机器人限制进入，请5分钟后再试';
    stage('connecting', { ...CONNECTING_PATCH });
    later(stepMs, () => stage('login', { ...LOGIN_PATCH }));
    later(stepMs * 2, () => {
      stage('error', {
        connected: false,
        loggedIn: false,
        server: 'login',
        queuePosition: null,
        prompt: 'none',
        gameMode: 2,
        lastError,
      });
      scheduleCleanExit(2, 120);
    });
    return;
  }

  const slow = scenario === 'slow_login';
  const readyAt = scheduleLoginPhases({ slow });

  if (scenario === 'never_main') {
    later(readyAt, () => stage('queue', { ...QUEUE_PATCH, queuePosition: 2 }));
    return;
  }

  if (skipQueue) {
    later(readyAt, () => {
      void enterMain().catch((err) => log(`enterMain error: ${err && err.message ? err.message : err}`));
    });
    return;
  }

  const third = Math.max(1, Math.round(queueMs / 3));
  const second = Math.max(1, Math.round(queueMs / 3));
  const last = Math.max(0, queueMs - third - second);
  later(readyAt, () => stage('queue', { ...QUEUE_PATCH, queuePosition: 2 }));
  later(readyAt + third, () => stage('queue', { ...QUEUE_PATCH, queuePosition: 1 }));
  later(readyAt + third + second, () => stage('queue', { ...QUEUE_PATCH, queuePosition: 0 }));
  later(readyAt + third + second + last, () => {
    void enterMain().catch((err) => log(`enterMain error: ${err && err.message ? err.message : err}`));
  });
}

// ---------------------------------------------------------------------------
// Stdin console (graceful stop), signals, ticker, start
// ---------------------------------------------------------------------------

function setupStdin() {
  if (!process.stdin) return;
  try {
    process.stdin.setEncoding('utf8');
    let buffer = '';
    process.stdin.on('data', (chunk) => {
      buffer += chunk;
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? '';
      for (const raw of lines) {
        const command = raw.trim().replace(/^\//, '').toLowerCase();
        if (!command) continue;
        if (command === 'quit' || command === 'exit' || command === 'stop' || command === 'disconnect') {
          log(`stdin command "${command}" -> graceful exit`);
          void gracefulExit(`stdin:${command}`, 0);
          return;
        }
      }
    });
    // Deliberately do NOT exit on stdin end/close: the runner launches MCC with
    // stdin on NUL, which fires 'end' immediately.
    process.stdin.on('end', () => {});
    process.stdin.on('error', () => {});
    process.stdin.resume();
  } catch {
    // stdin may be NUL or otherwise unusable; the interval keeps us alive.
  }
}

function installSignalHandlers() {
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP', 'SIGBREAK']) {
    try {
      process.on(signal, () => {
        log(`received ${signal}; writing disconnected state and exiting`);
        void gracefulExit(signal, 0);
      });
    } catch {
      // signal not supported on this platform
    }
  }
  process.on('unhandledRejection', (err) => {
    log(`unhandled rejection: ${err && err.message ? err.message : err}`);
  });
}

function startTicker() {
  stateTimer = setInterval(() => {
    if (exitScheduled) return;
    if (quitFile && fs.existsSync(quitFile)) {
      log(`FAKE_MCC_QUIT_FILE detected (${quitFile}) -> graceful exit`);
      void gracefulExit('quit-file', 0);
      return;
    }
    writeState();
  }, 250);
}

log(
  `starting config=${configPath} scenario=${scenario} step=${stepMs}ms queue=${skipQueue ? 'skipped' : `${queueMs}ms`} account=${account} server=${serverHost}:${serverPort}`,
);
log(
  `stateFile=${stateFile} botEnabled=${botEnabled} mcpEnabled=${mcpEnabled} mcp=${bindHost}:${mcpPort}${route} tokenEnv=${authTokenEnvVar} (token not printed)`,
);
setupStdin();
installSignalHandlers();
startTicker();
try {
  runScenario();
} catch (err) {
  log(`scenario error: ${err && err.stack ? err.stack : err}`);
}
