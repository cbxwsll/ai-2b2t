# ai2b2t DSH plugin

Host-only DeepSeek Harness (DSH) plugin that exposes the ai-2b2t cloud hub and
PC runner as `ai2b2t_*` tools. It lets the assistant operate a headless
Minecraft Console Client (MCC) bot on `2b2t.xin` **only when the user explicitly
asks**. Activating the plugin does not contact the hub or start the bot; only a
tool call does.

## Tools

| Tool | Purpose |
| --- | --- |
| `ai2b2t_status` | Cloud plan summary, runner online, merged account list, active jobs. |
| `ai2b2t_start` | Start account(s): default `primary`; `owner` only on request; `alt` for 小号. |
| `ai2b2t_stop` | Stop account(s) and remove them from the runner's desired list. |
| `ai2b2t_observe` | Compact snapshot: phase, position, health, chat, private messages, threats, damage, entities, active jobs. Inventory/players/events are opt-in. |
| `ai2b2t_action` | One gameplay action, including an `mcp` pass-through to any MCC tool. |
| `ai2b2t_batch` | Sequential steps (`action`/`mcp`/`macro`/`wait`/`wait_until`) in one runner call. |
| `ai2b2t_macro` | High-level macro: `goto`/`travel` (nearby reachable fallback by default; `near:false` or `radius` to control), `mine`, `follow`, `combat`, `eat`, `equip`, `offhand`, `auto_totem`, `pearl`, `pearl_go`, `storage_scan/put/take/rebalance`, `stop`. |
| `ai2b2t_travel` | Walk/path to coordinates and wait until arrival or a problem. |
| `ai2b2t_plan` | Cloud plan: `get`, `set`, `step`. |
| `ai2b2t_memory` | Cloud key-value memory: `get`, `set`, `delete`. |
| `ai2b2t_waypoints` | Writable landmark store (`memory.waypoints`): `list`, `get`, `add`, `update`, `delete`. |
| `ai2b2t_accounts` | Account list/management (public fields only; passwords are write-only). |
| `ai2b2t_job` | Poll a pending `{jobId}` or list recent jobs. |

Long RPCs return `{ "ok": true, "pending": true, "jobId": "..." }`; call
`ai2b2t_job` with that id. Runner-offline and hub errors return compact
`{ "ok": false, "error": { "code", "message" }, "hint" }` values.

## Configuration

Set in Plugins → ai2b2t (or `cordis.patch.yml`):

| Key | Default | Description |
| --- | --- | --- |
| `hubUrl` | `http://127.0.0.1:8791` | Base URL of your ai-2b2t cloud hub. |
| `agentToken` | empty | Agent bearer token from your hub (no token is embedded in the public build). |
| `deviceName` | hostname | `updatedBy` name on cloud plan/memory writes. |
| `requestTimeoutMs` | `45000` | Per-request hub timeout; long RPCs extend it. |
| `macroTimeoutMs` | `120000` | Wait before a macro returns `{pending:true, jobId}`. |

`cordis.patch.yml` inserts the plugin row with `config: {}`, so the schema
defaults apply. Build/install instructions are in the repository root README.

## Safety

The system prompt and runner policy enforce:

- Start/operate only on explicit user request.
- No public chat by default; private `/tell` only; sensitive coordinate/secret
  messages are refused.
- Base blocks inside `memory.base.regions` require explicit `allowBase:true`;
  surface/outside-base placement requires `allowOutsideBase:true`; pathfinding
  never digs.
- Mining must be at least 10,000 blocks from the base unless explicitly allowed.
- Hostile mobs may be auto-attacked; players only after 3 hits / 10-minute aggro
  or explicit PvP permission.
- Observed output is compact by default; inventory, nearby players and events are
  opt-in. Private messages default to the last 3; use `privateMessageCount`/`chatCount`.
