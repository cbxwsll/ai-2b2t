// Streamable-HTTP MCP client for MCC's embedded MCP server.
//
// Zero external dependencies: uses global fetch / AbortController / TextDecoder
// and node: builtins only. Handles both JSON and SSE (text/event-stream)
// responses, the initialize / notifications/initialized handshake, session
// expiry recovery and MCC's MccMcpResult envelope.
//
// Protocol notes (ModelContextProtocol.AspNetCore 1.4.1, Streamable HTTP):
// - Every POST carries `Authorization: Bearer <token>`,
//   `Content-Type: application/json` and
//   `Accept: application/json, text/event-stream`.
// - initialize may answer with either application/json or a text/event-stream
//   body; the server assigns `mcp-session-id` on that response.
// - Later requests carry `mcp-session-id` and `MCP-Protocol-Version`.
// - `notifications/initialized` is a JSON-RPC notification and answers 202
//   with no body.
// - A JSON-RPC response may arrive as an SSE event while the stream stays open;
//   stop reading as soon as the matching id arrives.

const CLIENT_INFO = Object.freeze({ name: 'ai2b2t-runner', version: '1.0.0' });
const DEFAULT_PROTOCOL_VERSION = '2025-06-18';
const DEFAULT_TIMEOUT_MS = 150000;
const DEFAULT_CONNECT_TIMEOUT_MS = 15000;
const RETRY_SLEEP_MS = 300;
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;

/**
 * Error raised by McpClient. `message` is always safe for user-facing logs
 * (no stack traces, no auth token). `code` is one of:
 *   mcp_unauthorized | mcp_unavailable | mcp_timeout | mcp_error |
 *   mcp_tool_error | mcc_tool_failed | <errorCode from a failed MCC result>
 * `status` is the HTTP status when the failure came from an HTTP response.
 * `data` carries the JSON-RPC error object / MccMcpResult data when available.
 */
export class McpError extends Error {
  constructor(code, message, options = {}) {
    const text = message === undefined || message === null || message === '' ? String(code || 'MCP error') : String(message);
    super(text);
    this.name = 'McpError';
    this.code = code === undefined || code === null || code === '' ? 'mcp_unavailable' : String(code);
    const { status, data, cause, staleSessionId } = options || {};
    if (status !== undefined) this.status = status;
    if (data !== undefined) this.data = data;
    if (cause !== undefined) this.cause = cause;
    // Internal marker used to decide whether a call may be retried after a
    // session bounce; not part of the public contract.
    if (staleSessionId !== undefined) this.staleSessionId = staleSessionId;
    if (options && options.sessionExpired === true) this.sessionExpired = true;
  }
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function positiveNumber(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function clip(text, max = 200) {
  const s = String(text ?? '').replace(/\s+/g, ' ').trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));
}

function safeStringify(value) {
  try {
    const text = JSON.stringify(value);
    return text === undefined ? String(value) : text;
  } catch {
    return String(value);
  }
}

/** Human-readable JSON-RPC error text, e.g. "Invalid params (code -32602)". */
function formatRpcError(error) {
  if (!isPlainObject(error)) return clip(error === undefined || error === null ? 'unknown error' : String(error));
  const message = typeof error.message === 'string' && error.message ? error.message : 'unknown error';
  return error.code === undefined || error.code === null ? message : `${message} (code ${error.code})`;
}

/** True when a JSON-RPC error looks like a missing/expired MCP session. */
function isSessionRpcError(error) {
  if (!isPlainObject(error)) return false;
  if (error.code === 404 || error.code === 'session_not_found') return true;
  const message = typeof error.message === 'string' ? error.message : '';
  const dataText = error.data === undefined ? '' : typeof error.data === 'string' ? error.data : safeStringify(error.data);
  const haystack = `${message} ${dataText}`.toLowerCase();
  if (!haystack.includes('session')) return false;
  if (error.code === -32001) return true;
  return /(not found|missing|invalid|expired|unknown|terminated|closed|does not exist|no session|unrecognized|stale|gone)/.test(haystack);
}

/** Extract useful text from a fetch failure without leaking headers. */
function networkErrorDetail(err) {
  const parts = [];
  const seen = new Set();
  const visit = (value, depth) => {
    if (!value || depth > 3 || seen.has(value)) return;
    if (typeof value === 'object') {
      seen.add(value);
      if (value.code) parts.push(String(value.code));
      const msg = typeof value.message === 'string' ? value.message : '';
      if (msg && msg !== 'fetch failed') parts.push(msg);
      if (Array.isArray(value.errors)) for (const inner of value.errors) visit(inner, depth + 1);
      if (value.cause) visit(value.cause, depth + 1);
    } else if (typeof value === 'string' && value.trim()) {
      parts.push(value.trim());
    }
  };
  visit(err, 0);
  const unique = [...new Set(parts.map((p) => p.trim()).filter(Boolean))];
  return clip(unique.join(': '), 300) || 'network error';
}

// ---------------------------------------------------------------------------
// SSE parsing helpers
// ---------------------------------------------------------------------------

/**
 * Split a buffer into complete SSE event blocks. Returns the unconsumed tail.
 * Handles LF and CRLF event separators (a CRLF split across chunks is kept in
 * the tail until complete). `flush` treats the remaining text as a final block.
 */
function takeSseBlocks(buffer, flush) {
  const blocks = [];
  let rest = buffer;
  for (;;) {
    const match = /\r?\n\r?\n/.exec(rest);
    if (!match) break;
    blocks.push(rest.slice(0, match.index));
    rest = rest.slice(match.index + match[0].length);
  }
  if (flush && rest.trim()) {
    blocks.push(rest);
    rest = '';
  }
  return { blocks, rest };
}

/** Extract the joined `data:` payload of one SSE event block, or null. */
function sseDataFromBlock(block) {
  const dataLines = [];
  for (const line of String(block).split(/\r?\n/)) {
    if (!line || line.startsWith(':')) continue; // comment / keep-alive
    if (line.startsWith('data:')) {
      let value = line.slice(5);
      if (value.startsWith(' ')) value = value.slice(1);
      dataLines.push(value);
    }
  }
  return dataLines.length ? dataLines.join('\n') : null;
}

function candidatesFromData(data) {
  if (typeof data !== 'string' || !data.trim() || data.trim() === '[DONE]') return [];
  let parsed;
  try {
    parsed = JSON.parse(data);
  } catch {
    return [];
  }
  return Array.isArray(parsed) ? parsed : [parsed];
}

/** Pick the JSON-RPC response matching `expectedId` from SSE data payloads. */
function pickSseResponse(data, expectedId) {
  for (const message of candidatesFromData(data)) {
    if (!isPlainObject(message)) continue;
    if (expectedId !== undefined && message.id === expectedId) return message;
    if (expectedId === undefined && (message.result !== undefined || message.error !== undefined)) return message;
  }
  return null;
}

/** Best-effort SSE parser for a fully-buffered body (e.g. wrong content-type). */
function parseSseText(text, expectedId) {
  const { blocks } = takeSseBlocks(String(text), true);
  for (const block of blocks) {
    const data = sseDataFromBlock(block);
    if (data === null) continue;
    const message = pickSseResponse(data, expectedId);
    if (message) return message;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Client
// ---------------------------------------------------------------------------

export class McpClient {
  /**
   * @param {object} opts
   * @param {number} opts.port            MCP HTTP port on the MCC instance.
   * @param {string} opts.token           Bearer token (never logged).
   * @param {string} [opts.host='127.0.0.1']
   * @param {string} [opts.path='/mcp']
   * @param {number} [opts.timeoutMs=150000]
   * @param {number} [opts.connectTimeoutMs=15000]
   * @param {string} [opts.protocolVersion='2025-06-18']
   * @param {Function|{debug?:Function}} [opts.log] debug sink; receives strings.
   */
  constructor(opts = {}) {
    const {
      port,
      token,
      host = '127.0.0.1',
      path: route = '/mcp',
      timeoutMs = DEFAULT_TIMEOUT_MS,
      connectTimeoutMs = DEFAULT_CONNECT_TIMEOUT_MS,
      protocolVersion = DEFAULT_PROTOCOL_VERSION,
      log = null,
    } = opts || {};

    if (port === undefined || port === null || port === '') throw new TypeError('McpClient: port is required');
    const portNumber = Number(port);
    if (!Number.isInteger(portNumber) || portNumber < 1 || portNumber > 65535) {
      throw new TypeError(`McpClient: invalid port ${JSON.stringify(port)}`);
    }

    this.port = portNumber;
    this.host = String(host || '127.0.0.1');
    const normalizedPath = String(route || '/mcp').trim() || '/mcp';
    this.path = normalizedPath.startsWith('/') ? normalizedPath : `/${normalizedPath}`;
    this.token = token === undefined || token === null ? '' : String(token);
    this.timeoutMs = positiveNumber(timeoutMs, DEFAULT_TIMEOUT_MS);
    this.connectTimeoutMs = positiveNumber(connectTimeoutMs, DEFAULT_CONNECT_TIMEOUT_MS);
    this.protocolVersion = String(protocolVersion || DEFAULT_PROTOCOL_VERSION);
    this.log = typeof log === 'function' ? log : log && typeof log.debug === 'function' ? (...args) => log.debug(...args) : null;

    this._closed = false;
    this._connected = false;
    this._connecting = null;
    this._recovering = null;
    this._sessionId = null;
    this._sessionInfo = null;
    this._negotiatedProtocolVersion = this.protocolVersion;
    this._nextId = 1;
    this._tools = null;
    this._toolsPromise = null;
    this._activeControllers = new Set();
  }

  /** `http://host:port/path` (e.g. http://127.0.0.1:34100/mcp). */
  get endpoint() {
    return `http://${this.host}:${this.port}${this.path}`;
  }

  /** Current MCP session id, or null before initialize / after reset. */
  get sessionId() {
    return this._sessionId;
  }

  /** True between a successful initialize handshake and reset/close/session loss. */
  get connected() {
    return this._connected;
  }

  _debug(message) {
    if (!this.log) return;
    try {
      this.log(`[mcp] ${message}`);
    } catch {
      // A broken logger must never break the client.
    }
  }

  // -------------------------------------------------------------------------
  // Connection lifecycle
  // -------------------------------------------------------------------------

  /**
   * Perform the initialize handshake if not already connected.
   * Retries ECONNREFUSED / fetch network errors (about every 300 ms) until
   * connectTimeoutMs, because MCC starts the MCP host shortly after joining.
   * Idempotent and safe to call concurrently.
   *
   * @returns {Promise<{sessionId:string|null, protocolVersion:string,
   *   serverInfo:object|null, capabilities:object, instructions:string|null}>}
   */
  async connect() {
    if (this._closed) throw new McpError('mcp_unavailable', 'MCP client is closed');
    if (this._connected) return this._sessionInfo;
    if (this._connecting) return this._connecting;
    const pending = this._connectWithRetry().finally(() => {
      if (this._connecting === pending) this._connecting = null;
    });
    this._connecting = pending;
    return pending;
  }

  async _connectWithRetry() {
    const budget = this.connectTimeoutMs;
    const deadline = Date.now() + budget;
    let lastErr = null;
    this._debug(`connect: initialize at ${this.endpoint} (budget ${budget} ms)`);

    while (Date.now() < deadline) {
      if (this._closed) throw new McpError('mcp_unavailable', 'MCP client is closed');
      if (deadline - Date.now() < 100) break;
      try {
        return await this._initializeOnce(deadline);
      } catch (err) {
        if (!(err instanceof McpError)) {
          lastErr = err;
        } else {
          // Wrong token is terminal; a timeout consumed the whole budget.
          if (err.code === 'mcp_unauthorized' || err.code === 'mcp_timeout') throw err;
          const retryable = err.status === undefined || err.status === 502 || err.status === 503 || err.status === 504;
          if (!retryable) throw err;
          lastErr = err;
        }
        if (this._closed) throw new McpError('mcp_unavailable', 'MCP client is closed');
        const left = deadline - Date.now();
        if (left < 100) break;
        const wait = Math.min(RETRY_SLEEP_MS, left);
        this._debug(`connect: ${lastErr.message}; retrying in ${Math.round(wait)} ms`);
        await sleep(wait);
      }
    }

    throw new McpError(
      'mcp_unavailable',
      `MCC MCP server unreachable at ${this.endpoint} after ${budget} ms${lastErr && lastErr.message ? ` (${clip(lastErr.message, 240)})` : ''}`,
      { cause: lastErr || undefined },
    );
  }

  async _initializeOnce(deadline) {
    const id = this._nextId++;
    const remaining = () => Math.max(1, deadline - Date.now());
    const body = {
      jsonrpc: '2.0',
      id,
      method: 'initialize',
      params: {
        protocolVersion: this.protocolVersion,
        capabilities: {},
        clientInfo: { ...CLIENT_INFO },
      },
    };

    const { headers, message } = await this._post(body, {
      timeoutMs: remaining(),
      expectResponse: true,
      useSession: false,
      protocol: false,
      expectedId: id,
    });

    if (!isPlainObject(message)) {
      throw new McpError('mcp_unavailable', 'MCP initialize returned a malformed response');
    }
    if (message.error) {
      // A JSON-RPC error during initialize is not transient; `status: 200` keeps
      // the connect loop from retrying it for the whole budget.
      throw new McpError('mcp_unavailable', `MCP initialize failed: ${formatRpcError(message.error)}`, {
        status: 200,
        data: message.error.data,
      });
    }
    const result = isPlainObject(message.result) ? message.result : null;
    if (!result) throw new McpError('mcp_unavailable', 'MCP initialize response is missing result');

    const sessionId = headers.get('mcp-session-id') || null;
    const negotiated =
      typeof result.protocolVersion === 'string' && result.protocolVersion ? result.protocolVersion : this.protocolVersion;

    // Provisional session so notifications/initialized carries the headers.
    this._sessionId = sessionId;
    this._negotiatedProtocolVersion = negotiated;
    this._connected = false;
    this._sessionInfo = null;

    try {
      await this._post(
        { jsonrpc: '2.0', method: 'notifications/initialized' },
        { timeoutMs: remaining(), expectResponse: false, useSession: true, protocol: true },
      );
    } catch (err) {
      this._sessionId = null;
      this._negotiatedProtocolVersion = this.protocolVersion;
      throw err;
    }

    this._connected = true;
    this._sessionInfo = {
      sessionId,
      protocolVersion: negotiated,
      serverInfo: isPlainObject(result.serverInfo) ? result.serverInfo : null,
      capabilities: isPlainObject(result.capabilities) ? result.capabilities : {},
      instructions: typeof result.instructions === 'string' ? result.instructions : null,
    };
    this._debug(`connect: ready (session ${sessionId ? 'assigned' : 'none'}, protocol ${negotiated})`);
    return this._sessionInfo;
  }

  _invalidateSession() {
    this._connected = false;
    this._sessionId = null;
    this._sessionInfo = null;
    this._negotiatedProtocolVersion = this.protocolVersion;
  }

  /**
   * Drop the current session and cached tool schemas so a later connect()
   * starts a fresh handshake. Does not abort in-flight requests and does not
   * undo close().
   */
  reset() {
    this._invalidateSession();
    this._tools = null;
    this._toolsPromise = null;
  }

  /**
   * Abort in-flight requests and release the session. close() is terminal:
   * use reset() to keep the client reusable, or create a new McpClient.
   */
  async close() {
    this._closed = true;
    for (const controller of [...this._activeControllers]) {
      try {
        controller.abort();
      } catch {
        // ignore
      }
    }
    this._activeControllers.clear();
    this._invalidateSession();
    this._tools = null;
    this._toolsPromise = null;
    const pending = [this._connecting, this._recovering].filter(Boolean);
    if (pending.length) await Promise.allSettled(pending);
  }

  /**
   * Reset and reconnect after a missing/expired session. Concurrent callers
   * share one recovery, and a caller whose stale session was already replaced
   * by someone else does not bounce the new session.
   */
  async _recoverSession(staleSessionId = null) {
    if (this._closed) throw new McpError('mcp_unavailable', 'MCP client is closed');
    const stale = staleSessionId === undefined ? null : staleSessionId;
    if (this._recovering) return this._recovering;
    if (this._connected && this._sessionId !== stale) return; // already recovered
    const pending = (async () => {
      this._invalidateSession();
      try {
        await this.connect();
      } catch (err) {
        if (err instanceof McpError && err.code === 'mcp_unauthorized') throw err;
        throw new McpError(
          'mcp_unavailable',
          `MCP session expired and reconnect failed: ${err && err.message ? clip(err.message, 300) : String(err)}`,
          { cause: err },
        );
      }
    })().finally(() => {
      if (this._recovering === pending) this._recovering = null;
    });
    this._recovering = pending;
    return pending;
  }

  // -------------------------------------------------------------------------
  // Low-level HTTP
  // -------------------------------------------------------------------------

  _headers(useSession, useProtocol) {
    const headers = {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    };
    if (this.token) headers.Authorization = `Bearer ${this.token}`;
    if (useSession && this._sessionId) headers['mcp-session-id'] = this._sessionId;
    if (useProtocol && this._negotiatedProtocolVersion) headers['MCP-Protocol-Version'] = this._negotiatedProtocolVersion;
    return headers;
  }

  _transportError(err, { timedOut, ms }) {
    if (timedOut) return new McpError('mcp_timeout', `MCP request timed out after ${Math.round(ms)} ms`, { cause: err });
    if (this._closed) return new McpError('mcp_unavailable', 'MCP client closed', { cause: err });
    if (err && (err.name === 'AbortError' || err.name === 'TimeoutError')) {
      return new McpError('mcp_timeout', `MCP request timed out after ${Math.round(ms)} ms`, { cause: err });
    }
    return new McpError(
      'mcp_unavailable',
      `Cannot reach MCC MCP server at ${this.endpoint}: ${networkErrorDetail(err)}`,
      { cause: err },
    );
  }

  /**
   * POST one JSON-RPC message. Returns the JSON-RPC response object for
   * requests, or `{message:null}` for notifications. Throws McpError for
   * transport / HTTP-level failures; JSON-RPC `error` payloads are returned to
   * the caller so requests can map them differently.
   */
  async _post(body, { timeoutMs = this.timeoutMs, expectResponse = true, useSession = true, protocol = true, expectedId } = {}) {
    if (this._closed) throw new McpError('mcp_unavailable', 'MCP client is closed');
    const ms = Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.max(1, Math.floor(timeoutMs)) : this.timeoutMs;
    const method = typeof body?.method === 'string' ? body.method : 'request';
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, ms);
    this._activeControllers.add(controller);
    const sessionSent = useSession && Boolean(this._sessionId);
    const staleSessionId = sessionSent ? this._sessionId : null;

    try {
      let res;
      try {
        res = await fetch(this.endpoint, {
          method: 'POST',
          headers: this._headers(useSession, protocol),
          body: JSON.stringify(body),
          signal: controller.signal,
        });
      } catch (err) {
        throw this._transportError(err, { timedOut, ms });
      }

      const status = res.status;
      const contentType = String(res.headers.get('content-type') || '').toLowerCase();

      if (status === 401 || status === 403) {
        const detail = await res.text().catch(() => '');
        throw new McpError(
          'mcp_unauthorized',
          `MCC MCP server rejected the auth token (HTTP ${status})${detail ? `: ${clip(detail)}` : ''}`,
          { status },
        );
      }

      if (!expectResponse) {
        // Notifications expect 202/204; drain any small body unless it is SSE.
        if (contentType.includes('text/event-stream')) {
          try {
            await res.body?.cancel();
          } catch {
            // ignore
          }
        } else {
          await res.text().catch(() => '');
        }
        if (status >= 200 && status < 300) return { status, headers: res.headers, message: null };
        const error = await this._httpErrorFor(body, res, status, contentType, { sessionSent, staleSessionId });
        throw error;
      }

      if (status === 400 || status === 404) {
        throw await this._httpErrorFor(body, res, status, contentType, { sessionSent, staleSessionId, expectResponse: true });
      }

      if (status < 200 || status >= 300) {
        const text = await res.text().catch(() => '');
        throw new McpError('mcp_unavailable', `MCP server returned HTTP ${status} for ${method}${text ? `: ${clip(text)}` : ''}`, { status });
      }

      if (contentType.includes('text/event-stream')) {
        const message = await this._readSse(res, expectedId);
        if (!message) throw new McpError('mcp_unavailable', `MCP SSE stream ended before a response to ${method}`);
        return { status, headers: res.headers, message };
      }

      const text = await res.text();
      if (!text.trim()) {
        throw new McpError('mcp_unavailable', `MCP server returned an empty response to ${method}`, { status });
      }
      try {
        return { status, headers: res.headers, message: JSON.parse(text) };
      } catch {
        // Some proxies drop the content-type; accept a fully buffered SSE body.
        const message = parseSseText(text, expectedId);
        if (message) return { status, headers: res.headers, message };
        throw new McpError('mcp_unavailable', `MCP server returned a non-JSON response to ${method}`, { status });
      }
    } catch (err) {
      if (err instanceof McpError) throw err;
      throw this._transportError(err, { timedOut, ms });
    } finally {
      clearTimeout(timer);
      this._activeControllers.delete(controller);
    }
  }

  /** Build an mcp_unavailable error for a non-2xx HTTP response. */
  async _httpErrorFor(body, res, status, contentType, { sessionSent, staleSessionId, expectResponse = false } = {}) {
    const method = typeof body?.method === 'string' ? body.method : 'request';
    let text = '';
    if (!contentType.includes('text/event-stream')) {
      text = await res.text().catch(() => '');
    } else {
      try {
        await res.body?.cancel();
      } catch {
        // ignore
      }
    }
    let rpcError = null;
    if (text.trim()) {
      try {
        const parsed = JSON.parse(text);
        const candidate = Array.isArray(parsed) ? parsed[0] : parsed;
        if (isPlainObject(candidate) && candidate.error) rpcError = candidate.error;
      } catch {
        // not JSON; plain text body is used as detail
      }
    }
    const sessionRelated = status === 400 || status === 404 || (rpcError !== null && isSessionRpcError(rpcError));
    const detail = rpcError ? `: ${formatRpcError(rpcError)}` : text.trim() ? `: ${clip(text)}` : '';
    const err = new McpError('mcp_unavailable', `MCP ${method} rejected with HTTP ${status}${detail}`, {
      status,
      data: rpcError || undefined,
    });
    // A 400/404 on a request that carried a session means the server dropped
    // it; callers may reset, reconnect and retry once.
    if (sessionRelated && sessionSent) {
      err.sessionExpired = true;
      if (staleSessionId) err.staleSessionId = staleSessionId;
    }
    return err;
  }

  /** Read an SSE response incrementally until the JSON-RPC response arrives. */
  async _readSse(res, expectedId) {
    if (!res.body || typeof res.body.getReader !== 'function') {
      // Fallback for unusual fetch polyfills: read the complete body.
      return parseSseText(await res.text(), expectedId);
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const { blocks, rest } = takeSseBlocks(buffer, false);
        buffer = rest;
        for (const block of blocks) {
          const data = sseDataFromBlock(block);
          if (data === null) continue;
          const message = pickSseResponse(data, expectedId);
          if (message) {
            this._debug(`sse: response received for id ${String(expectedId)}; closing stream early`);
            return message;
          }
        }
      }
      buffer += decoder.decode();
      const { blocks } = takeSseBlocks(buffer, true);
      for (const block of blocks) {
        const data = sseDataFromBlock(block);
        if (data === null) continue;
        const message = pickSseResponse(data, expectedId);
        if (message) return message;
      }
      return null;
    } finally {
      try {
        await reader.cancel();
      } catch {
        // stream may already be closed/aborted
      }
    }
  }

  /** Send one JSON-RPC request and return its response message. */
  async _rpc(method, params = {}, { timeoutMs } = {}) {
    const id = this._nextId++;
    const body = { jsonrpc: '2.0', id, method, params };
    const { message } = await this._post(body, {
      timeoutMs: timeoutMs === undefined ? this.timeoutMs : timeoutMs,
      expectResponse: true,
      useSession: true,
      protocol: true,
      expectedId: id,
    });
    if (!isPlainObject(message)) throw new McpError('mcp_unavailable', `MCP ${method}: malformed JSON-RPC response`);
    if (message.id !== id) throw new McpError('mcp_unavailable', `MCP ${method}: JSON-RPC response id mismatch`);
    return message;
  }

  // -------------------------------------------------------------------------
  // Tools
  // -------------------------------------------------------------------------

  /**
   * Fetch and cache `tools/list`; returns the raw tool descriptors array.
   * A session drop while listing is recovered once.
   */
  async listTools() {
    if (this._tools) return this._tools;
    if (this._toolsPromise) return this._toolsPromise;
    const pending = this._fetchTools().finally(() => {
      if (this._toolsPromise === pending) this._toolsPromise = null;
    });
    this._toolsPromise = pending;
    return pending;
  }

  async _fetchTools() {
    if (this._closed) throw new McpError('mcp_unavailable', 'MCP client is closed');
    await this.connect();

    for (let attempt = 0; attempt < 2; attempt++) {
      const staleSessionId = this._sessionId;
      try {
        const rpc = await this._rpc('tools/list', {});
        if (rpc.error) {
          if (isSessionRpcError(rpc.error)) {
            if (attempt === 0) {
              await this._recoverSession(staleSessionId);
              continue;
            }
            throw new McpError('mcp_unavailable', `MCP session error during tools/list: ${formatRpcError(rpc.error)}`, {
              data: rpc.error.data,
            });
          }
          throw new McpError('mcp_error', `MCP tools/list failed: ${formatRpcError(rpc.error)}`, { data: rpc.error.data });
        }
        const tools = isPlainObject(rpc.result) && Array.isArray(rpc.result.tools) ? rpc.result.tools : [];
        this._tools = tools;
        return tools;
      } catch (err) {
        if (err instanceof McpError && err.sessionExpired) {
          if (attempt === 0) {
            await this._recoverSession(err.staleSessionId === undefined ? staleSessionId : err.staleSessionId);
            continue;
          }
          throw new McpError('mcp_unavailable', `MCP session expired during tools/list: ${err.message}`, {
            status: err.status,
            data: err.data,
          });
        }
        throw err;
      }
    }
    throw new McpError('mcp_unavailable', 'MCP tools/list failed after session recovery');
  }

  /** Best-effort tool schema load; failures are returned, not thrown. */
  async _ensureTools() {
    if (this._tools) return this._tools;
    try {
      return await this.listTools();
    } catch (err) {
      return { error: err };
    }
  }

  /**
   * Map provided argument keys onto the tool's declared inputSchema property
   * names: exact match first, then case-insensitive, otherwise leave as-is.
   */
  _normalizeArgs(name, args) {
    const input = isPlainObject(args) ? args : {};
    const tools = Array.isArray(this._tools) ? this._tools : [];
    if (!tools.length) return { ...input };
    let tool = tools.find((t) => isPlainObject(t) && t.name === name);
    if (!tool) tool = tools.find((t) => isPlainObject(t) && typeof t.name === 'string' && t.name.toLowerCase() === name.toLowerCase());
    const properties = isPlainObject(tool) && isPlainObject(tool.inputSchema) && isPlainObject(tool.inputSchema.properties)
      ? tool.inputSchema.properties
      : null;
    if (!properties) return { ...input };

    const keys = Object.keys(properties);
    const exact = new Set(keys);
    const lower = new Map(keys.map((key) => [key.toLowerCase(), key]));
    const out = {};

    // Exact matches win over case-insensitive collisions.
    for (const [key, value] of Object.entries(input)) {
      if (exact.has(key)) out[key] = value;
    }
    for (const [key, value] of Object.entries(input)) {
      if (exact.has(key)) continue;
      const match = lower.get(key.toLowerCase());
      if (match) {
        if (!(match in out)) out[match] = value;
      } else {
        out[key] = value;
      }
    }
    return out;
  }

  /**
   * Call one MCC MCP tool.
   *
   * @param {string} name
   * @param {object} [args]
   * @param {{timeoutMs?:number}} [opts]
   * @returns {Promise<{ok:true, data:any, message:string|null}>}
   * @throws {McpError}
   */
  async callTool(name, args = {}, opts = {}) {
    if (typeof name !== 'string' || !name.trim()) {
      throw new TypeError('McpClient.callTool(name, args, opts): name must be a non-empty string');
    }
    if (args === undefined || args === null) args = {};
    if (!isPlainObject(args)) throw new TypeError('McpClient.callTool(name, args, opts): args must be a plain object');
    const timeoutMs = opts && Number.isFinite(Number(opts.timeoutMs)) && Number(opts.timeoutMs) > 0
      ? Number(opts.timeoutMs)
      : this.timeoutMs;

    await this.connect();

    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        // Lazily load schemas for argument normalization; a failed tools/list
        // must not prevent the tool call itself.
        let toolsFailed = null;
        try {
          const tools = await this._ensureTools();
          if (tools && tools.error) toolsFailed = tools.error;
          else if (Array.isArray(tools)) this._tools = tools;
        } catch (err) {
          toolsFailed = err;
        }
        if (toolsFailed && !(toolsFailed instanceof McpError && toolsFailed.sessionExpired && attempt === 0)) {
          this._debug(`tools/list unavailable; calling ${name} without arg normalization (${clip(toolsFailed.message || toolsFailed, 160)})`);
        }

        const callArgs = this._normalizeArgs(name, args);
        const usedSessionId = this._sessionId;
        const rpc = await this._rpc('tools/call', { name, arguments: callArgs }, { timeoutMs });

        if (rpc.error) {
          if (isSessionRpcError(rpc.error)) {
            if (attempt === 0) {
              await this._recoverSession(usedSessionId);
              continue;
            }
            throw new McpError('mcp_unavailable', `MCP session error while calling ${name}: ${formatRpcError(rpc.error)}`, {
              data: rpc.error.data,
            });
          }
          throw new McpError('mcp_error', `MCP error calling ${name}: ${formatRpcError(rpc.error)}`, { data: rpc.error.data });
        }
        return this._parseToolResult(name, rpc.result);
      } catch (err) {
        if (err instanceof McpError && err.sessionExpired) {
          if (attempt === 0) {
            const stale = err.staleSessionId === undefined ? null : err.staleSessionId;
            await this._recoverSession(stale);
            continue;
          }
          throw new McpError(
            'mcp_unavailable',
            `MCP session expired while calling ${name} and could not be re-established: ${clip(err.message, 240)}`,
            { status: err.status, data: err.data },
          );
        }
        throw err;
      }
    }
    throw new McpError('mcp_unavailable', `MCP tool call ${name} failed after session recovery`);
  }

  /**
   * Turn a tools/call result into the runner's compact result shape.
   * MccMcpResult `{success,errorCode,message,data}` is unwrapped; a bare
   * non-JSON text result is returned as `data` text.
   */
  _parseToolResult(name, result) {
    if (!isPlainObject(result)) {
      if (typeof result === 'string') return { ok: true, data: result, message: null };
      return { ok: true, data: result === undefined ? null : result, message: null };
    }

    const content = Array.isArray(result.content) ? result.content : [];
    const textParts = [];
    for (const item of content) {
      if (isPlainObject(item) && item.type === 'text' && typeof item.text === 'string') textParts.push(item.text);
    }
    const text = textParts.join('\n');
    const structured = result.structuredContent;

    if (result.isError === true) {
      const detail = text.trim() ? text : structured !== undefined ? safeStringify(structured) : `MCP tool ${name} returned an error`;
      throw new McpError('mcp_tool_error', detail, { data: structured === undefined ? undefined : structured });
    }

    let parsed;
    let haveParsed = false;
    if (text.trim()) {
      try {
        parsed = JSON.parse(text);
        haveParsed = true;
      } catch {
        haveParsed = false;
      }
    }
    if (structured !== undefined) {
      if (!haveParsed) {
        parsed = structured;
        haveParsed = true;
      } else if (
        isPlainObject(structured) &&
        typeof structured.success === 'boolean' &&
        (!isPlainObject(parsed) || typeof parsed.success !== 'boolean')
      ) {
        // Plain text/JSON payload plus a structured MccMcpResult envelope.
        parsed = structured;
      }
    }

    if (!haveParsed) return { ok: true, data: text, message: null };

    if (isPlainObject(parsed)) {
      if (parsed.success === false) {
        const code = parsed.errorCode || 'mcc_tool_failed';
        const message = parsed.message || text || `MCC tool ${name} failed`;
        throw new McpError(code, String(message), {
          data: parsed.data === undefined ? undefined : parsed.data,
        });
      }
      if (parsed.success === true) {
        return {
          ok: true,
          data: parsed.data === undefined ? null : parsed.data,
          message: parsed.message === undefined ? null : parsed.message,
        };
      }
      return {
        ok: true,
        data: parsed,
        message: parsed.message === undefined ? null : parsed.message,
      };
    }
    return { ok: true, data: parsed, message: null };
  }
}

export default McpClient;
