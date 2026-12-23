# ai-2b2t cloud hub

Node 22 ESM service that stores the shared ai-2b2t plan / memory / accounts /
runner state and relays agent RPCs to the PC runner over a WebSocket. The
wire contract is [`../contract/protocol.md`](../contract/protocol.md).

Public URL: `http://127.0.0.1:8791` (Caddy `handle_path /ai2b2t/*` ->
`127.0.0.1:8791`). Example deployment: `/opt/ai-2b2t` as `ai2b2t-hub.service`.
Runtime: Node >= 22, dependency: `ws` only.

```
cloud/
  hub.mjs              entry point: env/config, HTTP + WS server, signals, graceful shutdown
  src/config.mjs       env loading/validation, seed-file loader
  src/crypto.mjs       AES-256-GCM secret encryption + constant-time token compare
  src/validate.mjs     limits + request validators
  src/errors.mjs       HttpError + error envelope helpers
  src/logger.mjs       JSONL logger (stdout/journal + logs/hub.log), secret redaction
  src/store.mjs        atomic JSON persistence: plan/memory/accounts/runtime/jobs
  src/relay.mjs        runner WebSocket relay, RPC jobs, replacement/disconnect/idle handling
  src/app.mjs          HTTP routes, auth, body limits, cache headers
  test/unit.test.mjs          node:test unit tests (no network)
  test/integration.test.mjs   spawns the real hub locally, HTTP + WS + restart
  test/fake-runner.mjs        standalone fake runner CLI (ping/echo/slow/fail/hang)
  test/lib/                   fake runner + fetch client helpers
```

## Running

```bash
# required: AI2B2T_AGENT_TOKEN, AI2B2T_RUNNER_TOKEN, AI2B2T_STATE_KEY
node hub.mjs --check        # validate env + seed, print a safe summary
node hub.mjs                # start (default 127.0.0.1:8791)
node --test test/unit.test.mjs
node test/integration.test.mjs
```

Environment (see `../deploy/hub.env.template`): `AI2B2T_HOST` (127.0.0.1),
`AI2B2T_PORT` (8791), `AI2B2T_ROOT` (parent of `cloud/`), `AI2B2T_DATA_DIR`
(`<root>/data`), `AI2B2T_LOG_DIR` (`<root>/logs`), `AI2B2T_SEED_FILE`
(`<root>/seed.json`), `AI2B2T_HUB_NAME` (`ai2b2t-hub`),
`AI2B2T_WS_IDLE_TIMEOUT_MS` (120000), `AI2B2T_LOG_STDOUT` (1/0).

## HTTP API

All responses are JSON `{ok:true,...}` or `{ok:false,error:{code,message}}` and
carry `Cache-Control: no-store, no-cache, must-revalidate, max-age=0`,
`Pragma: no-cache`, `Expires: 0`, `X-Content-Type-Options: nosniff`,
`X-Request-Id`. Nothing is cached (the hub or Caddy); GETs always read memory
state written synchronously before the preceding POST responded.

| Method | Path | Auth | Notes |
| --- | --- | --- | --- |
| GET | `/`, `/api/health` | none | health: `{ok, service:"ai2b2t-hub", version:"1.0.0", runnerOnline, time}` |
| GET | `/api/state` | agent | `{ok, plan, memory, runner, accounts, jobs, serverTime}`; `accounts` public only |
| GET/POST | `/api/plan` | agent | POST merges provided scalar fields; `steps` replaces; `updatedAt`/`updatedBy` stamped |
| GET/POST | `/api/memory` | agent | POST `{set?, delete?, updatedBy?}`; values any JSON; <= 200 KiB total |
| POST | `/api/rpc` | agent | `{method, params?, waitMs?, runner?}`; see below |
| GET | `/api/jobs`, `/api/jobs/:id` | agent | newest first, max 100 retained; unknown id -> 404 `job_not_found` |
| POST | `/api/accounts` | agent | `{action:"upsert"|"delete"|"list"}`; returns `{ok, accounts}` public |
| GET | `/api/accounts` | agent | extension: same as `action:"list"` |
| GET | `/api/runner/config` | runner only | `{ok, accounts:[{id,name,password,role,enabled,autoRegister,note}], hub:{name}}`; fresh decrypt every call |
| POST | `/api/log` | agent | `{level?, message, data?}`; appended to `logs/hub.log` (redacted) -> `{ok:true}` |
| GET | `/api/events` | agent | extension: last 50 runner `event` frames |
| WS | `/ws/runner?token=...` | runner | see below |

Auth is `Authorization: Bearer <token>` (constant-time SHA-256 compare). The
agent token is rejected on runner routes and the runner token on agent routes.
HTTP statuses: 400 validation/invalid JSON, 401 unauthorized, 404 not found,
405 method not allowed (`Allow` header), 413 body > 1 MiB, 415 unsupported
Content-Encoding, 500 generic (stack only in the log).

**Domain errors use HTTP 200 with the error envelope** so clients can always
read `body.ok`: `runner_offline` (no WS open), `runner_busy` (> 90 unanswered
requests), and a runner's `ok:false` result passed through as
`{ok:false,error:{code,message}}`. Clients should inspect `body.ok`, not only
`res.ok`.

`POST /api/rpc`: `waitMs` default 30000, clamped to 0..180000; `0` returns
pending immediately. Responses: `{ok:true,result}`, `{ok:false,error}`,
`{ok:true,pending:true,jobId}`. A late response is matched by request id and
completes the job; the hub never sends a cancel. `runner` is accepted for
forward compatibility and ignored (single-runner hub).

Plan semantics: `goal`, `notes`, `currentStepId`, `nextStep`, `updatedBy`
merge; `steps` replaces. Step = `{id, title, status, note?}` with status
`pending|in_progress|done|blocked`, max 200 steps, unique ids. `currentStepId`
may be `null` or must reference a step; replacing `steps` without passing
`currentStepId` auto-clears a stale one. `updatedBy` defaults to `"agent"`.
`goal` <= 2000 chars, `notes` <= 16000, step title <= 300, step note <= 4000.

Memory semantics: deletes apply first, then sets (set wins for a shared key).
Keys are 1..128 chars, no control chars, and `__proto__`/`prototype`/
`constructor` are rejected. The serialized size of the whole memory object is
checked before committing; over-limit returns 400 `memory_limit_exceeded` and
changes nothing.

Accounts: public projection is exactly
`{id,name,role,enabled,registered,autoRegister,note}`. Passwords are write-only
and only ever returned by `GET /api/runner/config` with the runner token.
Upsert add requires `role`, `name`, `password`; `id` defaults to the role
(`alt`), or a supplied unique id; a missing password on update keeps the old
one; an empty-string password is treated as not provided; `id` targets an
update. Adding with a derived id that already exists -> 409 `account_exists`;
deleting a missing id -> 404 `account_not_found`. `registered` may be set by
upsert (it is informational). Note: IDs matching `[A-Za-z0-9][A-Za-z0-9_-]{0,39}`.

## WebSocket relay

`ws://127.0.0.1:8791/ws/runner?token=<runnerToken>` or
`ws://127.0.0.1:8791/ws/runner?token=...`; `Authorization: Bearer` is also
accepted. Bad/missing token -> HTTP 401 before the upgrade. Bad path -> 404.
Messages (`maxPayload` 1 MiB, no compression):

- runner -> hub: `hello`, `state`, `response`, `event` (validated; malformed
  messages are logged and ignored; unknown types ignored).
- hub -> runner: `request`, `replaced`.

One active connection. A new authenticated connection replaces the old one: the
old socket gets `{type:"replaced"}` and is closed with code 4001; requests that
were in flight on the old socket fail with `runner_replaced`. On disconnect the
hub keeps the last snapshot, serves it with `online:false`, fails pending jobs
with `runner_offline`, and health reports `runnerOnline:false`. An idle watchdog
closes connections that send nothing for 120 s (the runner is expected to send
state at least every 3 s). `hello` is recommended but not required; `state`
before/without `hello` is accepted. If the runner never sent a state but sent
`hello`, `/api/state.runner` is a skeleton built from `hello`. With no state and
no hello ever, `runner` is `null` (or the last snapshot from a previous run with
`online:false` after restart).

`runtime.json` writes are throttled to at most 1/s with a trailing write; a
disconnect writes immediately. `GET /api/runner/config` always reads/decrypts
from the store, so account changes are picked up by the runner's next fetch
(no WS notifications are sent for account changes).

## Persistence, limits, secrets

`data/` (dir 0700, files 0600, atomic temp+fsync+rename, no partial files):

- `plan.json` — plan object.
- `memory.json` — `{version, updatedAt, updatedBy, memory}`.
- `accounts.json` — `{version, updatedAt, accounts:[{id,name,role,enabled,registered,autoRegister,note,passwordEnc,createdAt,updatedAt}]}`.
- `runtime.json` — `{version, updatedAt, runner, hello, lastConnectedAt, lastDisconnectedAt}`.
- `jobs.json` — `{version, updatedAt, jobs:[...]}` (max 100, newest first).

On startup any pending job from a previous process is marked failed
`hub_restarted`; on graceful shutdown pending jobs fail `hub_shutdown`. A
corrupt state file is renamed to `<file>.corrupt-<ts>` and defaults are used.

Passwords: AES-256-GCM, key = scrypt(stateKey, random 16-byte salt, N=16384,
r=8, p=1) -> 32 bytes; random 12-byte nonce; 16-byte tag; AAD =
`ai2b2t:v1:account:<id>`. Stored record contains kdf params, salt, nonce, tag,
ciphertext (base64) and never plaintext. Plaintext exists in memory only while
decrypting for the authenticated runner config response.

Seeding: on startup the seed file (`/opt/ai-2b2t/seed.json`, a copy of
`.secrets/hub.json`) is reconciled **add-missing-only**: accounts missing from
`accounts.json` are created (encrypted) from the seed, existing accounts are
never overwritten, so changed passwords / names / `enabled` flags survive
restarts and re-seeds. Seed passwords are registered for log redaction.

Logs: JSONL to stdout (systemd journal) and `logs/hub.log` (rotated at 5 MiB,
one `.1` backup). Known secrets (agent token, runner token, state key, every
account password known to the process) are redacted from messages and nested
fields; request bodies and Authorization headers are never logged. `POST
/api/log` entries are redacted too. No stack traces are sent to clients.

Limits: HTTP body <= 1 MiB; memory <= 200 KiB; plan <= 200 steps; 50 accounts;
100 jobs retained; 90 unanswered RPCs; WS message <= 1 MiB; plan strings as
above; account name <= 64, password <= 256, note <= 1000; log message <= 4000,
log data <= 16 KiB.

## Design notes / caveats

- **No cache**: `no-store` + `Pragma: no-cache` are set on every JSON response;
  Caddy has no cache layer for this route. POSTs persist synchronously before
  responding, so the next GET (even via a proxy that honours no-store) sees the
  change.
- **HTTP 200 for domain errors** (`runner_offline`, runner `ok:false`) is
  deliberate; see above. Only protocol-level problems use 4xx/5xx.
- **Seed reconciliation is add-missing-only**, not overwrite-on-every-start;
  this preserves API edits (e.g. disabling the owner account) across restarts.
  If the seed file is missing, the hub starts with whatever `accounts.json`
  contains (or none) and logs a warning; no seed passwords are ever sent to the
  hub over the network.
- **Restart safety**: jobs pending at startup become `failed`/`hub_restarted`;
  in-flight HTTP long-polls are resolved with `runner_offline`/`hub_shutdown`
  or `runner_replaced` when applicable.
- The runner token is in the WS URL query per contract; ensure Caddy access
  logging is off for this route (the current Caddyfile has no access logs). The
  hub itself never logs the query string.
- Graceful shutdown waits up to 3 s; `systemd` uses `SIGTERM`, `Restart=always`.
- `/api/state.runner` keeps the last snapshot with `online:false` on disconnect
  (per lead/contract), while `runnerOnline` in `/api/health` is the live WS
  truth. A runner that never connected yields `null`.
