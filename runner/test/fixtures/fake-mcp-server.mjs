// Dependency-free fake MCC MCP server (Streamable HTTP, JSON + SSE responses).
//
// Used by mcp-client tests and by the fake MCC process. It mirrors the
// ModelContextProtocol.AspNetCore 1.4.1 behaviour the real MCC host exposes:
//   POST /mcp  Authorization: Bearer <token>
//   - initialize            -> result (JSON or SSE) + `mcp-session-id` header
//   - notifications/...     -> 202, no body
//   - later requests        -> require `mcp-session-id` (404 if missing or
//                              unknown) and `MCP-Protocol-Version` (400 if
//                              missing/unsupported)
//   - tools/list            -> { tools }
//   - tools/call            -> handler(name, args) wrapped in a CallToolResult
//
// The response body mode is fixed per server (`responseMode: 'sse' | 'json'`)
// and can be switched with setResponseMode(). For SSE, `keepSseOpenMs` keeps
// the stream open after the event so clients that stop reading early can be
// tested.

import http from 'node:http';
import crypto from 'node:crypto';

export const SUPPORTED_PROTOCOL_VERSIONS = Object.freeze(['2025-06-18', '2025-03-26', '2024-11-05']);
export const DEFAULT_PROTOCOL_VERSION = '2025-06-18';
const MAX_BODY_BYTES = 2 * 1024 * 1024;
const SESSION_HEADER = 'mcp-session-id';
const PROTOCOL_HEADER = 'mcp-protocol-version';

/**
 * A small set of mcc_* tool descriptors used when no `tools` option is given.
 * `mcc_send_chat` deliberately advertises `Text` (capital T) so client-side
 * argument normalization (`text` -> `Text`) is exercised.
 */
export const DEFAULT_MCC_TOOLS = Object.freeze([
  {
    name: 'mcc_send_chat',
    description: 'Send chat text or slash-command to the connected Minecraft server.',
    inputSchema: {
      type: 'object',
      properties: { Text: { type: 'string', description: 'Text to send to server chat.' } },
      required: ['Text'],
    },
  },
  {
    name: 'mcc_player_state',
    description: 'Get current controlled player state.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'mcc_player_stats',
    description: 'Get current controlled player stats, orientation, and location.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'mcc_players_list',
    description: 'List currently known online players.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'mcc_players_detailed',
    description: 'List online players with UUID, latency, gamemode, and tracked coordinates when available.',
    inputSchema: {
      type: 'object',
      properties: {
        includeSelf: { type: 'boolean' },
        includeCoordinates: { type: 'boolean' },
      },
    },
  },
  {
    name: 'mcc_chat_history',
    description: 'Get recent chat/system lines seen by MCC.',
    inputSchema: {
      type: 'object',
      properties: { maxCount: { type: 'integer' }, includeJson: { type: 'boolean' } },
    },
  },
  {
    name: 'mcc_recent_events',
    description: 'Get recent high-signal MCP runtime events after a given event ID.',
    inputSchema: {
      type: 'object',
      properties: {
        afterId: { type: 'integer' },
        maxCount: { type: 'integer' },
        typeFilter: { type: 'string' },
      },
    },
  },
  {
    name: 'mcc_move_to',
    description: 'Request movement/pathing to a world coordinate and verify arrival.',
    inputSchema: {
      type: 'object',
      properties: {
        x: { type: 'number' },
        y: { type: 'number' },
        z: { type: 'number' },
        allowUnsafe: { type: 'boolean' },
        allowDirectTeleport: { type: 'boolean' },
        maxOffset: { type: 'integer' },
        minOffset: { type: 'integer' },
        timeoutMs: { type: 'integer' },
      },
      required: ['x', 'y', 'z'],
    },
  },
]);

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function defaultHandler(name, args) {
  return { success: true, data: { tool: name, args: isPlainObject(args) ? args : {} }, message: null };
}

/** Wrap a handler return value into an MCP CallToolResult. */
export function toCallToolResult(value) {
  if (value === undefined || value === null) return { content: [] };
  if (typeof value === 'string') return { content: [{ type: 'text', text: value }] };
  if (isPlainObject(value) && Array.isArray(value.content)) {
    // Already a CallToolResult ({content, isError?, structuredContent?}).
    return value;
  }
  return { content: [{ type: 'text', text: JSON.stringify(value) }] };
}

function normalizeRoute(route) {
  let routeText = String(route || '/mcp').trim() || '/mcp';
  if (!routeText.startsWith('/')) routeText = `/${routeText}`;
  return routeText;
}

function routeKey(pathname) {
  const p = String(pathname || '/').replace(/\/+$/, '');
  return p || '/';
}

function isAuthorized(req, token) {
  if (!token) return true; // auth disabled
  const header = typeof req.headers?.authorization === 'string' ? req.headers.authorization : '';
  if (!/^Bearer[ ]/i.test(header)) return false;
  return header.slice(7) === token;
}

function firstHeader(req, name) {
  const value = req.headers ? req.headers[name] : undefined;
  return Array.isArray(value) ? value[0] : value;
}

/**
 * Start a fake Streamable-HTTP MCP server on 127.0.0.1.
 *
 * @param {object} [options]
 * @param {number} [options.port=0]       0 picks an ephemeral port.
 * @param {string} [options.host='127.0.0.1']
 * @param {string} [options.path='/mcp']  Route path.
 * @param {string} [options.token]        Required Bearer token; falsy disables auth.
 * @param {'sse'|'json'} [options.responseMode='sse']
 * @param {Function} [options.handler]    `(name, args, ctx) => result | Promise<result>`;
 *   result may be an MccMcpResult-like object, a raw string, or a CallToolResult.
 * @param {Array} [options.tools]         tools/list descriptors (default DEFAULT_MCC_TOOLS).
 * @param {number} [options.keepSseOpenMs=0] Keep SSE streams open this long after the event.
 * @param {Function} [options.log]        Optional debug sink.
 * @returns {Promise<{url:string, port:number, calls:Array, close:Function, setHandler:Function,
 *   setTools:Function, setResponseMode:Function, expireSessions:Function, dropSession:Function}>}
 */
export async function createFakeMcpServer(options = {}) {
  const opt = options || {};
  const host = opt.host === undefined ? '127.0.0.1' : String(opt.host);
  const requestedPort = opt.port === undefined ? 0 : Number(opt.port);
  if (!Number.isInteger(requestedPort) || requestedPort < 0 || requestedPort > 65535) {
    throw new TypeError(`createFakeMcpServer: invalid port ${JSON.stringify(opt.port)}`);
  }
  const route = normalizeRoute(opt.path);
  const routeBase = routeKey(route);
  const token = opt.token === undefined || opt.token === null ? '' : String(opt.token);
  let responseMode = opt.responseMode === undefined ? 'sse' : String(opt.responseMode);
  if (responseMode !== 'sse' && responseMode !== 'json') {
    throw new TypeError(`createFakeMcpServer: responseMode must be "sse" or "json", got ${JSON.stringify(opt.responseMode)}`);
  }
  const keepSseOpenMs = Math.max(0, Number(opt.keepSseOpenMs) || 0);
  const log = typeof opt.log === 'function' ? opt.log : null;
  const debug = (message) => {
    if (!log) return;
    try {
      log(`[fake-mcp] ${message}`);
    } catch {
      // ignore broken logger
    }
  };

  let handler = typeof opt.handler === 'function' ? opt.handler : defaultHandler;
  let tools = Array.isArray(opt.tools) ? opt.tools : DEFAULT_MCC_TOOLS;

  /** @type {Array<{method:string, name:string|null, args:any, sessionId:string|null}>} */
  const calls = [];
  const sessions = new Set();
  const sessionProtocols = new Map();
  const openResponses = new Set();
  const timers = new Set();
  let closed = false;

  function trackResponse(res) {
    openResponses.add(res);
    res.on('close', () => openResponses.delete(res));
  }

  function safeWriteHead(res, status, headers) {
    if (res.destroyed || res.writableEnded || res.headersSent) return false;
    try {
      res.writeHead(status, headers);
      return true;
    } catch {
      return false;
    }
  }

  function sendText(res, status, text, extraHeaders = {}) {
    const payload = String(text ?? '');
    const headers = {
      'Content-Type': 'text/plain; charset=utf-8',
      'Content-Length': Buffer.byteLength(payload),
      ...extraHeaders,
    };
    if (!safeWriteHead(res, status, headers)) return;
    try {
      res.end(payload);
    } catch {
      // connection went away
    }
  }

  function sendJson(res, status, value, extraHeaders = {}) {
    const payload = JSON.stringify(value);
    const headers = {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': Buffer.byteLength(payload),
      ...extraHeaders,
    };
    if (!safeWriteHead(res, status, headers)) return;
    try {
      res.end(payload);
    } catch {
      // connection went away
    }
  }

  function sendRpcError(res, id, code, message) {
    sendJson(res, 200, {
      jsonrpc: '2.0',
      id: id === undefined ? null : id,
      error: { code, message },
    });
  }

  function sendSessionError(res, id, message) {
    // Streamable HTTP: unknown/missing session -> 404. Include a JSON-RPC error
    // body so clients may also detect it from the payload.
    sendJson(
      res,
      404,
      { jsonrpc: '2.0', id: id === undefined ? null : id, error: { code: -32001, message } },
    );
  }

  function trackSseTimer(res, timer) {
    timers.add(timer);
    const cleanup = () => {
      clearTimeout(timer);
      timers.delete(timer);
    };
    res.on('close', cleanup);
    res.on('finish', cleanup);
  }

  function sendRpc(req, res, id, result, extraHeaders = {}) {
    const message = { jsonrpc: '2.0', id, result };
    if (responseMode === 'json') {
      sendJson(res, 200, message, extraHeaders);
      return;
    }
    const headers = {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      ...extraHeaders,
    };
    if (!safeWriteHead(res, 200, headers)) return;
    trackResponse(res);
    try {
      res.write(`event: message\ndata: ${JSON.stringify(message)}\n\n`);
    } catch {
      return;
    }
    if (keepSseOpenMs > 0) {
      const timer = setTimeout(() => {
        timers.delete(timer);
        try {
          if (!res.writableEnded) res.end();
        } catch {
          // ignore
        }
      }, keepSseOpenMs);
      if (typeof timer.unref === 'function') timer.unref();
      trackSseTimer(res, timer);
    } else {
      try {
        res.end();
      } catch {
        // ignore
      }
    }
  }

  async function readBody(req) {
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        const err = new Error('Request body too large');
        err.statusCode = 413;
        throw err;
      }
      chunks.push(chunk);
    }
    return Buffer.concat(chunks).toString('utf8');
  }

  async function handle(req, res) {
    res.on('error', () => {});
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    if (routeKey(url.pathname) !== routeBase) {
      sendText(res, 404, 'Not Found');
      return;
    }
    if (!isAuthorized(req, token)) {
      sendText(res, 401, 'Unauthorized');
      return;
    }
    if ((req.method || 'GET').toUpperCase() !== 'POST') {
      sendText(res, 405, 'Method Not Allowed', { Allow: 'POST' });
      return;
    }

    let raw;
    try {
      raw = await readBody(req);
    } catch (err) {
      sendText(res, err.statusCode || 400, err.message || 'Bad Request');
      return;
    }

    let body;
    try {
      body = raw.trim() ? JSON.parse(raw) : null;
    } catch {
      sendText(res, 400, 'Bad Request: invalid JSON');
      return;
    }
    if (!isPlainObject(body) || typeof body.method !== 'string' || !body.method) {
      sendRpcError(res, isPlainObject(body) ? body.id : null, -32600, 'Invalid Request');
      return;
    }

    const method = body.method;
    const id = body.id;
    const params = isPlainObject(body.params) ? body.params : {};
    const isNotification = id === undefined || id === null;

    // initialize is the only request allowed without a session.
    if (method === 'initialize') {
      if (isNotification) {
        sendRpcError(res, null, -32600, 'Invalid Request: initialize must be a request with an id');
        return;
      }
      const newSessionId = crypto.randomUUID();
      sessions.add(newSessionId);
      const requested = typeof params.protocolVersion === 'string' && params.protocolVersion ? params.protocolVersion : DEFAULT_PROTOCOL_VERSION;
      sessionProtocols.set(newSessionId, requested);
      calls.push({ method, name: null, args: params, sessionId: newSessionId });
      debug(`initialize session=${newSessionId.slice(0, 8)}… protocol=${requested}`);
      sendRpc(
        req,
        res,
        id,
        {
          protocolVersion: requested,
          capabilities: { tools: {} },
          serverInfo: { name: 'fake-mcc-mcp', version: '1.0.0' },
        },
        { [SESSION_HEADER]: newSessionId },
      );
      return;
    }

    // All later requests must carry a known session and the protocol version.
    const sessionId = firstHeader(req, SESSION_HEADER) || null;
    if (!sessionId || !sessions.has(sessionId)) {
      sendSessionError(res, id, sessionId ? 'Session not found' : 'Missing mcp-session-id header');
      return;
    }
    const protocolVersion = firstHeader(req, PROTOCOL_HEADER) || null;
    if (!protocolVersion) {
      sendText(res, 400, 'Bad Request: missing MCP-Protocol-Version header');
      return;
    }
    if (!SUPPORTED_PROTOCOL_VERSIONS.includes(protocolVersion) && protocolVersion !== sessionProtocols.get(sessionId)) {
      sendText(res, 400, `Bad Request: unsupported MCP-Protocol-Version ${protocolVersion}`);
      return;
    }

    // JSON-RPC notifications get 202 with no body, in either response mode.
    if (isNotification || method.startsWith('notifications/')) {
      calls.push({ method, name: null, args: params, sessionId });
      if (method === 'notifications/initialized') debug('notifications/initialized acknowledged (202)');
      if (!safeWriteHead(res, 202, { 'Content-Length': '0' })) return;
      try {
        res.end();
      } catch {
        // ignore
      }
      return;
    }

    if (method === 'ping') {
      calls.push({ method, name: null, args: params, sessionId });
      sendRpc(req, res, id, {});
      return;
    }

    if (method === 'tools/list') {
      calls.push({ method, name: null, args: params, sessionId });
      sendRpc(req, res, id, { tools });
      return;
    }

    if (method === 'tools/call') {
      const name = typeof params.name === 'string' ? params.name : '';
      const args = isPlainObject(params.arguments) ? params.arguments : {};
      calls.push({ method, name, args, sessionId });
      if (!name) {
        sendRpcError(res, id, -32602, 'Invalid params: tool name is required');
        return;
      }
      let value;
      try {
        value = await handler(name, args, {
          sessionId,
          protocolVersion,
          calls,
          request: body,
          server: api,
        });
      } catch (err) {
        debug(`handler error for ${name}: ${err && err.message ? err.message : String(err)}`);
        sendRpcError(res, id, -32603, `Tool handler error: ${err && err.message ? err.message : String(err)}`);
        return;
      }
      sendRpc(req, res, id, toCallToolResult(value));
      return;
    }

    sendRpcError(res, id, -32601, `Method not found: ${method}`);
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch((err) => {
      debug(`unhandled error: ${err && err.stack ? err.stack : String(err)}`);
      if (res.destroyed || res.writableEnded) return;
      if (!res.headersSent) {
        try {
          sendText(res, 500, 'Internal Server Error');
        } catch {
          // ignore
        }
      } else {
        try {
          res.end();
        } catch {
          // ignore
        }
      }
    });
  });

  await new Promise((resolve, reject) => {
    const onError = (err) => {
      server.off('listening', onListening);
      reject(err);
    };
    const onListening = () => {
      server.off('error', onError);
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(requestedPort, host);
  });

  const address = server.address();
  const actualPort = address && typeof address === 'object' ? address.port : requestedPort;
  const urlHost = host === '0.0.0.0' ? '127.0.0.1' : host === '::' ? '[::1]' : host;
  const url = `http://${urlHost}:${actualPort}${route}`;

  async function close() {
    if (closed) return;
    closed = true;
    for (const timer of timers) clearTimeout(timer);
    timers.clear();
    for (const res of [...openResponses]) {
      try {
        if (!res.writableEnded) res.end();
      } catch {
        // ignore
      }
    }
    openResponses.clear();
    sessions.clear();
    sessionProtocols.clear();
    await new Promise((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        resolve();
      };
      try {
        server.close(done);
      } catch {
        done();
      }
      try {
        server.closeAllConnections?.();
      } catch {
        // ignore
      }
      // Extremely defensive: never hang tests on a stuck socket.
      const timer = setTimeout(done, 1000);
      if (typeof timer.unref === 'function') timer.unref();
    });
  }

  const api = {
    /** Full endpoint URL, e.g. http://127.0.0.1:12345/mcp */
    url,
    /** Actual bound port (useful when port: 0 was requested). */
    port: actualPort,
    host,
    path: route,
    /** Live record of accepted requests: {method, name, args, sessionId}. */
    calls,
    /** Close the listener and destroy open connections. */
    close,
    /** Replace the tools/call handler; pass null to restore the echo default. */
    setHandler(fn) {
      if (fn !== null && fn !== undefined && typeof fn !== 'function') {
        throw new TypeError('setHandler(fn): fn must be a function or null');
      }
      handler = fn || defaultHandler;
    },
    /** Replace the tools/list descriptors. */
    setTools(list) {
      if (!Array.isArray(list)) throw new TypeError('setTools(list): list must be an array');
      tools = list;
    },
    /** Switch between 'sse' and 'json' response bodies for later requests. */
    setResponseMode(mode) {
      if (mode !== 'sse' && mode !== 'json') throw new TypeError('setResponseMode(mode): mode must be "sse" or "json"');
      responseMode = mode;
    },
    /** Drop all sessions so the next request with an old session gets 404. */
    expireSessions() {
      const count = sessions.size;
      sessions.clear();
      sessionProtocols.clear();
      return count;
    },
    /** Drop one session id. */
    dropSession(sessionId) {
      sessionProtocols.delete(sessionId);
      return sessions.delete(sessionId);
    },
    /** Number of live sessions. */
    get sessionCount() {
      return sessions.size;
    },
    get responseMode() {
      return responseMode;
    },
    get keepSseOpenMs() {
      return keepSseOpenMs;
    },
    get closed() {
      return closed;
    },
  };

  return api;
}

export default createFakeMcpServer;
