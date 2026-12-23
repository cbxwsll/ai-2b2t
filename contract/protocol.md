# ai-2b2t shared contract (v1)

This document is the single source of truth for the pieces built in parallel.
Everyone: do not change field names or semantics without telling the lead.

## Product in one paragraph

A DeepSeek Harness (DSH) plugin lets the assistant operate a **headless Minecraft
Console Client (MCC)** session on the user's PC to play `2b2t.xin`. The cloud
server `127.0.0.1` stores the shared plan/status and relays agent commands to a
runner daemon on the PC. The bot only starts playing when the agent is asked to.
The MCC source is extended with a `2b2t.xin` auto-login/quiz/queue bot. Gameplay
actions are executed through MCC's built-in MCP server (already in the source).
The runner adds scheduling, macros, and compact observations.

## Hard requirements

- Bot is **headless** (MCC console client). No Minecraft GUI, no screen automation.
- **Offline accounts only**. 2b2t.xin login uses server chat commands (`/reg`, `/l`).
- **Server-per-IP limits**: at most **1** account on the login/queue server and at
  most **2** accounts on the main server, from the runner IP. The runner must
  queue locally, e.g. A login/queue -> A in main -> B login/queue -> A+B in main
  -> C waits -> A or B leaves -> C starts.
- **Only on user request**: the runner may stay connected idle, but must not start
  accounts / log in / play until an `ai2b2t_start` (or equivalent) call. No
  autonomous AI loop.
- **Cloud continuity**: plan, steps, next step, notes, memory, account list,
  runner state live on the cloud hub, so any device can read/continue.
- **Fast AI**: batch actions and runner-side macros, compact observations.
- **No rendering-only goals**: mod features are exposed as AI-callable functions.
  Key parity targets: Baritone pathing/mining/follow, Meteor combat/totems/eating,
  WaveXin auto-login/quiz/enter/check-in and entity awareness, Xaero-style
  waypoints in memory.

## Accounts

Roles:
- `owner` = 大号: human's main account, used by AI only when explicitly requested.
- `primary` = 主号: AI default account.
- `alt` = 小号: other AI accounts (currently none, supported for later).

Seeded accounts (passwords are in `.secrets/hub.json` and are encrypted at rest
on the hub; agent tools must never return passwords):
- `owner`: name `BotOwner`, password `CHANGE_ME_PASSWORD`
- `primary`: name `BotPrimary`, password `CHANGE_ME_PASSWORD` (created/registered by the bot
  via `/reg` on first login; `autoRegister: true`)

Public account object:
```json
{ "id": "primary", "name": "BotPrimary", "role": "primary", "enabled": true,
  "registered": false, "autoRegister": true, "note": "" }
```
`registered` is informational (updated by us after first successful `/reg`).

## Project layout and ownership

```
ai-2b2t/
  contract/protocol.md          lead (read-only for others)
  Minecraft-Console-Client/     mcc-bot (MCC source + build instructions)
  cloud/                        cloud-hub (hub source; deployed at /root/ai-2b2t)
  runner/                       runner (daemon source; runs on PC)
  plugin/                       plugin (DSH bundle)
  build/mcc-win-x64/            mcc-bot output (published exe)
  config/                       generated local configs/logs (secrets excluded)
  docs/                         shared reference docs
  .secrets/hub.json             lead-owned local secrets (root pw, tokens, key)
  README.md                     lead final user guide
```
Write only in your scope; coordinate with the lead before touching shared files.

## Cloud hub

- Public base URL: `http://127.0.0.1:8791` (Caddy `handle_path /ai2b2t/*` ->
  `127.0.0.1:8791`; plain `http://127.0.0.1:8791` inside the server).
- Server path: `/root/ai-2b2t/` (code, `data/`, `logs/`), systemd unit
  `ai2b2t-hub.service`.
- Health: `GET /api/health` (no auth) -> `{ "ok": true, "service": "ai2b2t-hub",
  "version": "1.0.0", "runnerOnline": true/false, "time": "ISO" }`.
- Auth:
  - Agent (DSH plugin): `Authorization: Bearer <agentToken>`.
  - Runner: `Authorization: Bearer <runnerToken>` (REST and WS `?token=`).
- Tokens are in `.secrets/hub.json` under `hub.agentToken` / `hub.runnerToken`.
- State files on hub: `data/plan.json`, `data/memory.json`, `data/accounts.json`
  (passwords AES-256-GCM encrypted with `hub.stateKey`), `data/runtime.json`.
- Limits: JSON bodies <= 1 MiB, memory <= 200 KiB total, plan <= 200 steps.

### Agent REST API

All responses are JSON `{ "ok": true, ... }` or
`{ "ok": false, "error": { "code": "...", "message": "..." } }`.

- `GET /api/state` -> `{ ok, plan, memory, runner, accounts, jobs, serverTime }`.
  `runner` is the latest runner snapshot (null if offline). `accounts` are public
  (no passwords).
- `GET /api/plan` -> `{ ok, plan }`.
- `POST /api/plan` body: any subset of
  `{ goal, steps, currentStepId, nextStep, notes, updatedBy }`.
  `steps` is an array of `{ id, title, status, note? }` where status is one of
  `pending | in_progress | done | blocked`; passing `steps` replaces the array.
  Merge semantics for scalar fields; server sets `updatedAt` and `updatedBy`.
  Returns `{ ok, plan }`.
- `GET /api/memory` -> `{ ok, memory }` (flat object).
- `POST /api/memory` body: `{ set?: {key: value}, delete?: [key], updatedBy? }`.
  Values may be any JSON value. Returns `{ ok, memory }`.
- `POST /api/rpc` body: `{ method, params?, waitMs?, runner? }`.
  Forwards to the connected runner. Waits up to `waitMs` (default 30000, max
  180000). If the runner answers in time: `{ ok: true, result }` or
  `{ ok: false, error }`. If not: `{ ok: true, pending: true, jobId }`.
  If no runner is connected: `{ ok: false, error: { code: "runner_offline", ... } }`.
- `GET /api/jobs` -> `{ ok, jobs: [...] }` (recent, newest first).
- `GET /api/jobs/:id` -> `{ ok, job }` where job is
  `{ id, method, status: "pending"|"done"|"failed", result?, error?, startedAt,
     finishedAt? }`.
- `POST /api/accounts` body:
  - `{ action: "upsert", account: { id?, name, password?, role, enabled?, autoRegister?, note? } }`
    (id required for update; if adding, id is derived from role or supplied).
    A missing password on update keeps the old one.
  - `{ action: "delete", id }`
  - `{ action: "list" }`
  Returns `{ ok, accounts }` (public).
- `GET /api/runner/config` (runner token only) -> `{ ok, accounts: [{id,name,password,role,enabled,autoRegister,note}], hub: {name} }`.
- `POST /api/log` (agent) body `{ level?, message, data? }` -> appended to hub
  log; optional.

### Runner WebSocket

URL: `ws://127.0.0.1:8791/ws/runner?token=<runnerToken>` (or
`ws://127.0.0.1:8791/ws/runner?...` on the server). Only one runner connection
is expected; a new connection replaces the old one (hub tells old one with
`{type:"replaced"}`).

Runner -> hub:
- `{ "type": "hello", "runner": { "name": "my-pc", "hostname": "...", "version": "1.0.0" } }`
- `{ "type": "state", "state": <RunnerState> }` — send on change and at least
  every 3 s while connected. Full snapshot.
- `{ "type": "response", "id": "<requestId>", "ok": true, "result": <any> }` or
  `{ "type": "response", "id": "...", "ok": false, "error": { code, message } }`.
- `{ "type": "event", "event": { "kind": "log|bot|macro", ... } }` (optional).

Hub -> runner:
- `{ "type": "request", "id": "<requestId>", "method": "<method>", "params": {...} }`
- `{ "type": "replaced" }`

Hub keeps the last state in memory and writes `runtime.json` (throttled <= 1/s).
On disconnect it sets runner offline but keeps the last snapshot with
`online: false`.

### Runner state (full snapshot)

```json
{
  "online": true,
  "runner": { "name": "my-pc", "hostname": "PC", "version": "1.0.0",
              "startedAt": "ISO", "connectedAt": "ISO" },
  "updatedAt": "ISO",
  "desired": [{ "accountId": "primary", "target": "primary" }],
  "accounts": [
    {
      "id": "primary", "name": "BotPrimary", "role": "primary",
      "phase": "stopped|launching|connecting|login|register|compass|queue|main|disconnected|error",
      "running": false, "pid": null, "since": "ISO",
      "server": "login|main|unknown", "queuePosition": null,
      "position": { "x": 0.5, "y": 64, "z": 0.5, "dimension": "minecraft:overworld" },
      "health": null, "food": null, "mcpPort": null,
      "lastError": null, "registered": false, "jobId": null
    }
  ],
  "slots": { "login": 0, "queue": 0, "main": 0, "maxLogin": 1, "maxMain": 2 },
  "activeAccountId": "primary",
  "jobs": [{ "id": "...", "method": "macro", "status": "running|done|failed",
             "startedAt": "ISO" }],
  "limits": { "maxLogin": 1, "maxMain": 2 }
}
```
`online` should be true while the runner WS is connected. The hub may override
`online` when it knows the WS is down.

### Runner RPC methods

- `status` params `{}` -> RunnerState (quick).
- `start` params `{ targets?: string[], waitMs?: number }`.
  Targets are role names (`owner`, `primary`, `alt`), account ids, or names.
  Omitted/empty = `["primary"]`. Adds to desired list; scheduler begins
  respecting limits. `waitMs` (default 45000) is how long to wait for a useful
  state (at least the first target reaching `queue` or `main`) before returning.
  Returns RunnerState. Idempotent.
- `stop` params `{ targets?: string[] }`; omitted/empty = all desired. Stops the
  selected accounts, removes them from desired. Returns RunnerState.
- `observe` params `{ accountId?: string, includeInventory?: boolean,
  includePlayers?: boolean, chatCount?: number }` -> compact observation:
  ```json
  {
    "account": { "id": "...", "name": "...", "role": "...", "phase": "main",
                 "server": "main", "queuePosition": null },
    "position": { "x": 0, "y": 64, "z": 0, "dimension": "..." },
    "health": 20, "food": 20, "saturation": 5,
    "inventory": { "summary": [{ "item": "Diamond", "count": 3 }], "hotbar": [...],
                   "offhand": "TotemOfUndying" },
    "nearbyPlayers": [{ "name": "x", "distance": 12.3, "x": 1, "y": 64, "z": 2 }],
    "entities": [{ "type": "Sniffer", "count": 1 }],
    "chat": [{ "kind": "chat|system|private", "sender": "x", "text": "..." }],
    "events": [...],
    "login": { "prompt": "none|login|register|quiz", "quizQuestion": "...",
               "answer": "A", "queuePosition": 3 },
    "jobs": [...]
  }
  ```
  Keep it small by default (last ~15 chat lines, ~10 players, inventory summary).
  If the account is not running, return `{ "account": null, "hint": "..." }`.
- `action` params `{ accountId?: string, action: "<name>", ... }` -> `{ ok, result?, note? }`.
  Agent actions:
  - `chat` `{ message }` — send chat text (if it starts with `/`, sends command).
  - `command` `{ command }` — server command (leading `/` added if missing).
  - `move` `{ x, y, z, allowUnsafe?, timeoutMs? }` — MCC `mcc_move_to`; waits for
    verified arrival (MCC tool already verifies).
  - `move_player` `{ player, allowUnsafe?, timeoutMs? }`.
  - `look_at` `{ x, y, z }`; `look_angles` `{ yaw, pitch }`.
  - `dig` `{ x, y, z, durationSeconds? }`; `place` `{ x, y, z, face?, hand?, lookAtBlock? }`.
  - `use` `{}` (held item); `use_on` `{ x, y, z }`.
  - `select` `{ slot? }` (hotbar 1-9) or `{ item }` (MCC item type).
  - `attack` `{ entityId }` or `{ nearest?: true|"player"|"entity", type?, name?, radius? }`;
    `interact` `{ entityId, interaction?, hand? }`.
  - `inventory` `{ inventoryId? }` or `{ search: "query" }`.
  - `container` `{ action: "open"|"close"|"click"|"deposit"|"withdraw", ... }`
    (mapped to the MCC container tools).
  - `drop` `{ item, count?, slot? }`.
  - `pickup` `{ item, radius?, maxItems? }`.
  - `respawn`; `disconnect`; `quit`; `sneak` `{ enabled }`; `sprint` `{ enabled }`.
  - `hotbar` `{ slot }`; `raycast` `{ maxDistance? }`; `animation`; `run_internal` `{ command }`.
  - `mcp` `{ tool: "mcc_...", args: {...} }` — pass through any MCC MCP tool.
    This is the escape hatch that gives access to all 62 MCC tools.
  - `wait` `{ ms }`.
  Return the MCC tool result, compacted; never throw raw stack traces.
- `batch` params `{ accountId?: string, steps: Step[], stopOnError?: boolean,
  waitMs?: number }`. Step = one of:
  - `{ "action": "<agent action name>", ...params }`
  - `{ "mcp": { "tool": "mcc_...", "args": {...} } }`
  - `{ "macro": { "name": "...", "params": {...} } }`
  - `{ "wait": 500 }`
  - `{ "wait_until": { "condition": "...", "timeoutMs": 10000, "pollMs": 250 } }`
    conditions: `position_near(x,y,z,distance)`, `chat_contains(text)`,
    `health_below(n)`, `health_above(n)`, `inventory_has(item,count)`,
    `phase(phase)`.
  Runs sequentially on one account. Returns `{ ok, steps: [{ index, ok,
  result?, error?, durationMs }], stoppedEarly }`. `waitMs` is how long the
  RPC may wait; longer batches return a jobId (pending) to poll.
- `macro` params `{ accountId?: string, name, params?, waitMs? }`:
  - `goto` `{ x, y, z, allowUnsafe?, timeoutMs? }` — path + verify arrival.
  - `mine` `{ block, count?, radius?, timeoutMs? }` — find, reach, dig, collect
    drops; returns `{ mined, remaining?, stopped }`.
  - `follow` `{ player, durationMs?, distance? }`.
  - `combat` `{ player?|type?|entityId?, durationMs?, radius? }` — attack loop.
  - `eat` `{ untilFull?: true }` — select food, use, wait.
  - `equip`/`offhand` `{ item, slot? }` — move item to hotbar/offhand if feasible
    (best effort; report if unsupported).
  - `auto_totem` `{ enabled: true }` — best effort loop: keep a totem in offhand
    and/or use one when health is low; report limitations honestly.
  - `pearl` `{ x, y, z }`? (optional)
  - `stop` `{}` — stop any running macro for the account.
  Macros are long-running; they must be cancellable by `stop`/`stop` tool.
- `ping` -> `{ pong: true, time }`.

Every action must be gated by an account that is connected to the **main**
server, except `chat`/`command` which also work on the login/queue server if the
account is connected. Return a clear error (`not_in_main`, `account_not_running`,
`account_offline`) with a hint.

## MCC bot (`ai2b2t` bot, C#)

Config section `[ChatBot.Ai2b2t]`:
```toml
Enabled = true
StateFile = "C:/.../ai2b2t-state-primary.json"
Password = "CHANGE_ME_PASSWORD"
AutoLogin = true
AutoRegister = true
AutoQuiz = true
AutoEnter = true
AutoCheckin = false
Debug = false
```
- Writes the state file atomically after events and at least every 2 s.
- State JSON:
  ```json
  { "account": "BotPrimary", "phase": "connecting|login|register|login_success|entering|queue|main|disconnected|error",
    "connected": true, "loggedIn": false, "server": "login|main|unknown",
    "queuePosition": null, "position": {"x":0.5,"y":64,"z":0.5,"dimension":"..."},
    "onlinePlayers": 0, "prompt": "none|login|register|quiz|compass",
    "quizQuestion": null, "lastAnswer": null, "lastError": null,
    "updatedAt": "ISO" }
  ```
- Auto-login patterns: login text contains `登录`/`登陆`/`login` (not success),
  register text contains `注册`/`/reg`; success contains `登录成功`/`登陆成功`/
  `login successful`. Send `/l <password>` or `/reg <password> <password>`.
- Quiz: answer `2b2t.xin` queue questions with the option letter (A/B/C/D).
  Combine `docs/extracted/questions.json` (WaveXin regex bank) with the G_ues
  keyword bank (`redstone torch -> 15`, etc.). Answer after ~5 ticks, only when
  the message matches a known question, send just the letter.
- Enter: after login success/prompt, find the compass in the hotbar (item name
  contains compass/指南针 or custom name contains join/game/加入/游戏; fallback
  slot 3) and use it. Then detect queue vs main:
  - queue: `position in queue`, `queue position`, `排队位置`, `队列位置`, `正在排队`
  - main: position not (0.5, 0.5) and/or queue messages stop and world changed;
    record `server: "main"`.
- Disconnect/errors write `phase: disconnected|error` plus `lastError`.
- Do not crash MCC on any bot error; catch and log.
- Build: `build/mcc-win-x64/MinecraftClient.exe` self-contained win-x64, plus a
  Linux build if convenient. Keep the G_ues promotion bot untouched but default
  disabled in generated configs.
- Runner launches MCC with a generated config file and CLI overrides, e.g.:
  `MinecraftClient.exe <config> --console.general.consolemode=classic` and
  `MCC_MCP_AUTH_TOKEN` in the environment. The bot's state file, MCP port,
  account and password must be configurable per instance. Verify how MCC reads
  custom config files and whether `--file-input`/redirected stdio works; tell
  the lead the exact launch command.
- MCP server: enable `[ChatBot.McpServer]` with `BindHost = "127.0.0.1"`,
  per-instance `Port` (runner gives 34100, 34101, 34102), `RequireAuthToken =
  true`, `AuthTokenEnvVar = "MCC_MCP_AUTH_TOKEN"`. It only starts after joining
  a game; the runner uses the state file before that.

## DSH plugin

- Package under `plugin/`, installed with `plugin_manager install_bundle` (local
  directory) into the current profile. Host-only bundle + locale + icon + docs.
- Config: `hubUrl` (default `http://127.0.0.1:8791`), `agentToken` (default
  the real agent token so it works out of the box), `deviceName` (default
  `hostname()`), `requestTimeoutMs` (default 45000), `macroTimeoutMs` (default
  120000).
- Tools (all return compact JSON; descriptions tell the model when to use them):
  1. `ai2b2t_status` `{ includePlan?: true }` — plan + runner online + accounts +
     bot phases + active jobs. Always safe to call.
  2. `ai2b2t_start` `{ target?: string, targets?: string[], waitMs?: number }` —
     start the bot account(s). Default `primary`. Use `owner` for 大号, `alt` for
     小号. Only call when the user asks the bot to play/get online.
  3. `ai2b2t_stop` `{ target?: string, targets?: string[] }` — stop account(s);
     default all. Use when the user says stop/下线.
  4. `ai2b2t_observe` `{ accountId?: string, includeInventory?: boolean,
     includePlayers?: boolean, chatCount?: number }` — one compact snapshot.
  5. `ai2b2t_action` `{ accountId?, action, ...params }` — single gameplay
     action (chat, command, move, dig, place, use, select, attack, interact,
     inventory, container, drop, pickup, respawn, look_at, sneak, sprint, wait,
     mcp pass-through, etc.).
  6. `ai2b2t_batch` `{ accountId?, steps: Step[], stopOnError?: boolean }` —
     runner-side sequential multi-step plan (actions/macros/waits/wait_until);
     this is the main speed optimization.
  7. `ai2b2t_macro` `{ accountId?, name, params?, waitMs? }` — high-level macro
     (goto, mine, follow, combat, eat, auto_totem, stop, ...).
  8. `ai2b2t_plan` `{ action: "get"|"set"|"step", ... }` — cloud task plan.
     - get: `{}` -> `{ plan }`
     - set: `{ goal?, steps?, currentStepId?, nextStep?, notes? }`
     - step: `{ stepId, status?, note?, nextStep? }` convenience to update one
       step and current/next.
  9. `ai2b2t_memory` `{ action: "get"|"set"|"delete", key?, value? }` — cloud
     key-value memory (waypoints, base coords, preferences).
  10. `ai2b2t_accounts` `{ action: "list"|"upsert"|"delete", ... }` — manage
      accounts (never returns passwords; warns if adding/updating).
  11. `ai2b2t_job` `{ jobId?: string }` — poll a pending job (or list recent).
- Tool calls that take long: the hub returns `{ pending: true, jobId }` after
  `waitMs`; the tool should surface that clearly and instruct polling with
  `ai2b2t_job`. Prefer `waitMs` in tools 1000-45000; macros up to 120000.
- Default agent behavior is documented in the plugin detail doc and tool
  descriptions: first `ai2b2t_status`/observe; start only on user request; set a
  plan for multi-step tasks; use `ai2b2t_batch`/macros. The plugin must not
  auto-start the bot on activation.

## Auth/credential handling

- `hub.agentToken` goes into the plugin config (local). `hub.runnerToken` stays
  in `config/runner.json` on the PC (and in `.secrets/hub.json` for deployment).
- Account passwords are plaintext only in `.secrets/hub.json` (local), in the
  hub's encrypted store, and transiently in the runner / generated MCC config on
  the PC. Never log them; never include them in tool results.
- The root SSH password is only used by deployments; do not put it in the plugin
  or docs beyond the local secrets file.

## Deliverables / verification

- `ai2b2t_start` with `primary` -> bot registers `BotPrimary` if needed, enters
  main, `ai2b2t_observe` returns position/health/inventory; MCP action works.
- `ai2b2t_start` with `owner` -> `BotOwner` logs in (or registers if
  prompted) and enters.
- Two accounts -> both in main (or queue), scheduler respects 1 queue + 2 main.
- Plan/memory writes from one "device" (curl with agentToken) are visible from
  another (`ai2b2t_status`); runner state is visible from the plugin.
- Live evidence: logs/screenshots? Save command outputs in `docs/verification/`.
