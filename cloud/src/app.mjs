// HTTP API for the ai-2b2t hub.
//
// Auth:
//   agent routes:  Authorization: Bearer <agentToken>
//   runner routes: Authorization: Bearer <runnerToken>  (only GET /api/runner/config)
//   /api/health and / are unauthenticated.
//
// Envelope: {ok:true,...} / {ok:false,error:{code,message}}.
// HTTP-level errors: 400/401/404/405/413/415/500. Domain outcomes (runner
// offline, runner-side RPC failure) use HTTP 200 with {ok:false,error}, and
// pending RPC uses {ok:true,pending:true,jobId}; clients should always inspect
// body.ok. No stack traces or secrets are ever sent to clients.

import { randomBytes } from 'node:crypto';
import { HttpError, errorBody } from './errors.mjs';
import { safeEqualString } from './crypto.mjs';
import { isPlainObject } from './validate.mjs';
import {
  parseAccountsRequest,
  parseLogBody,
  parseMemoryPatch,
  parsePlanPatch,
  parseRpcBody,
} from './validate.mjs';

function sendJson(req, res, status, body, extraHeaders) {
  if (res.headersSent) {
    try {
      res.end();
    } catch {
      /* ignore */
    }
    return;
  }
  let payload;
  try {
    payload = JSON.stringify(body);
  } catch {
    payload = JSON.stringify(errorBody('internal_error', 'Internal server error'));
    status = 500;
  }
  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
    // The PC may reach the hub through a proxy/CDN; never let /api/* responses be cached.
    'Cache-Control': 'no-store, no-cache, must-revalidate, max-age=0',
    Pragma: 'no-cache',
    Expires: '0',
    'X-Content-Type-Options': 'nosniff',
    ...(extraHeaders || {}),
  };
  if (status === 413) headers.Connection = 'close';
  try {
    res.writeHead(status, headers);
  } catch {
    try {
      res.end();
    } catch {
      /* ignore */
    }
    return;
  }
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  res.end(payload);
}

/** Read a JSON object body with a hard byte limit. Empty body => {}. */
function readJsonBody(req, limit) {
  return new Promise((resolve, reject) => {
    const encoding = req.headers['content-encoding'];
    if (encoding && String(encoding).toLowerCase() !== 'identity') {
      reject(new HttpError(415, 'unsupported_media_type', 'Content-Encoding is not supported'));
      try {
        req.resume();
      } catch {
        /* ignore */
      }
      return;
    }
    const declared = req.headers['content-length'];
    if (declared !== undefined) {
      const length = Number(declared);
      if (Number.isFinite(length) && length > limit) {
        reject(new HttpError(413, 'payload_too_large', `Request body exceeds ${limit} bytes`));
        try {
          req.resume();
        } catch {
          /* ignore */
        }
        return;
      }
    }
    let size = 0;
    const chunks = [];
    let settled = false;
    const cleanup = () => {
      req.removeListener('data', onData);
      req.removeListener('end', onEnd);
      req.removeListener('error', onError);
      req.removeListener('aborted', onAborted);
    };
    const settle = (fn, value) => {
      if (settled) return;
      settled = true;
      cleanup();
      fn(value);
    };
    const onData = (chunk) => {
      if (settled) return;
      size += chunk.length;
      if (size > limit) {
        settle(reject, new HttpError(413, 'payload_too_large', `Request body exceeds ${limit} bytes`));
        try {
          req.resume();
        } catch {
          /* ignore */
        }
        return;
      }
      chunks.push(chunk);
    };
    const onEnd = () => {
      let raw;
      try {
        raw = Buffer.concat(chunks).toString('utf8');
      } catch {
        settle(reject, new HttpError(400, 'bad_request', 'Could not read request body'));
        return;
      }
      if (raw.trim() === '') {
        settle(resolve, {});
        return;
      }
      let parsed;
      try {
        parsed = JSON.parse(raw);
      } catch {
        settle(reject, new HttpError(400, 'invalid_json', 'Request body is not valid JSON'));
        return;
      }
      if (!isPlainObject(parsed)) {
        settle(reject, new HttpError(400, 'invalid_body', 'Request body must be a JSON object'));
        return;
      }
      settle(resolve, parsed);
    };
    const onError = () => settle(reject, new HttpError(400, 'bad_request', 'Could not read request body'));
    const onAborted = () => settle(reject, new HttpError(400, 'request_aborted', 'Request was aborted'));
    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
    req.on('aborted', onAborted);
  });
}

function bearerToken(req) {
  const header = req.headers['authorization'];
  if (typeof header !== 'string') return null;
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match ? match[1].trim() : null;
}

function clientIp(req) {
  const xff = req.headers['x-forwarded-for'];
  const first = typeof xff === 'string' ? xff.split(',')[0].trim() : '';
  return first || req.socket?.remoteAddress || 'unknown';
}

function methodAllowed(route, method) {
  if (route.methods.includes(method)) return true;
  return method === 'HEAD' && route.methods.includes('GET');
}

function nowIso() {
  return new Date().toISOString();
}

/**
 * Build the HTTP request handler.
 * @returns {(req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => void}
 */
export function createApp({ config, store, relay, logger }) {
  const routes = [
    {
      methods: ['GET'],
      path: '/',
      auth: 'none',
      handler: async () => ({
        body: {
          ok: true,
          service: config.service,
          version: config.version,
          time: nowIso(),
          hint: 'ai2b2t hub; see GET /api/health',
        },
      }),
    },
    {
      methods: ['GET'],
      path: '/api/health',
      auth: 'none',
      handler: async () => ({
        body: {
          ok: true,
          service: config.service,
          version: config.version,
          runnerOnline: relay.isOnline(),
          time: nowIso(),
        },
      }),
    },
    {
      methods: ['GET'],
      path: '/api/state',
      auth: 'agent',
      handler: async () => ({
        body: {
          ok: true,
          plan: store.getPlan(),
          memory: store.getMemory(),
          runner: store.getRunnerView(relay.isOnline()),
          accounts: store.listPublicAccounts(),
          jobs: store.listJobs(),
          serverTime: nowIso(),
        },
      }),
    },
    {
      methods: ['GET'],
      path: '/api/plan',
      auth: 'agent',
      handler: async () => ({ body: { ok: true, plan: store.getPlan() } }),
    },
    {
      methods: ['POST'],
      path: '/api/plan',
      auth: 'agent',
      handler: async ({ body }) => {
        const patch = parsePlanPatch(body);
        return { body: { ok: true, plan: store.updatePlan(patch) } };
      },
    },
    {
      methods: ['GET'],
      path: '/api/memory',
      auth: 'agent',
      handler: async () => ({ body: { ok: true, memory: store.getMemory() } }),
    },
    {
      methods: ['POST'],
      path: '/api/memory',
      auth: 'agent',
      handler: async ({ body }) => {
        const patch = parseMemoryPatch(body);
        return { body: { ok: true, memory: store.updateMemory(patch) } };
      },
    },
    {
      methods: ['POST'],
      path: '/api/rpc',
      auth: 'agent',
      handler: async ({ body }) => {
        const { method, params, waitMs } = parseRpcBody(body);
        const result = await relay.rpc(method, params, waitMs);
        return { body: result };
      },
    },
    {
      methods: ['GET'],
      path: '/api/jobs',
      auth: 'agent',
      handler: async () => ({ body: { ok: true, jobs: store.listJobs() } }),
    },
    {
      methods: ['GET'],
      pattern: /^\/api\/jobs\/([^/]+)$/,
      param: 'id',
      auth: 'agent',
      handler: async ({ params }) => {
        if (params.id.length > 128) throw new HttpError(404, 'job_not_found', 'Job not found');
        const job = store.getJob(params.id);
        if (!job) throw new HttpError(404, 'job_not_found', 'Job not found');
        return { body: { ok: true, job } };
      },
    },
    {
      methods: ['GET'],
      path: '/api/accounts',
      auth: 'agent',
      handler: async () => ({ body: { ok: true, accounts: store.listPublicAccounts() } }),
    },
    {
      methods: ['POST'],
      path: '/api/accounts',
      auth: 'agent',
      handler: async ({ body }) => {
        const request = parseAccountsRequest(body);
        let accounts;
        if (request.action === 'list') accounts = store.listPublicAccounts();
        else if (request.action === 'upsert') accounts = store.upsertAccount(request.account);
        else accounts = store.deleteAccount(request.id);
        return { body: { ok: true, accounts } };
      },
    },
    {
      methods: ['GET'],
      path: '/api/runner/config',
      auth: 'runner',
      handler: async () => ({
        body: {
          ok: true,
          accounts: store.getRunnerAccounts(),
          // Runner needs base/pearl/known-player policy data for auto chat and
          // safety; only the runner token can read this endpoint.
          memory: store.getMemory(),
          hub: { name: config.hubName },
        },
      }),
    },
    {
      methods: ['POST'],
      path: '/api/log',
      auth: 'agent',
      handler: async ({ body }) => {
        const entry = parseLogBody(body);
        logger.agent(entry);
        return { body: { ok: true } };
      },
    },
    {
      methods: ['GET'],
      path: '/api/events',
      auth: 'agent',
      handler: async () => ({ body: { ok: true, events: relay.getEvents() } }),
    },
  ];

  async function handleRequest(req, res) {
    const started = Date.now();
    const requestId = randomBytes(4).toString('hex');
    res.setHeader('X-Request-Id', requestId);
    const isRead = req.method === 'GET' || req.method === 'HEAD';
    let pathname = 'unknown';
    let errorCode = null;

    try {
      let url;
      try {
        url = new URL(req.url, 'http://localhost');
      } catch {
        throw new HttpError(400, 'bad_request', 'Invalid request URL');
      }
      pathname = url.pathname;
      if (pathname.length > 1 && pathname.endsWith('/')) pathname = pathname.slice(0, -1);

      const matching = routes.filter((r) => (r.pattern ? r.pattern.test(pathname) : r.path === pathname));
      if (matching.length === 0) throw new HttpError(404, 'not_found', 'Route not found');
      const route = matching.find((r) => methodAllowed(r, req.method));
      if (!route) {
        const allowed = new Set();
        for (const r of matching) {
          for (const m of r.methods) {
            allowed.add(m);
            if (m === 'GET') allowed.add('HEAD');
          }
        }
        errorCode = 'method_not_allowed';
        sendJson(req, res, 405, errorBody('method_not_allowed', `${req.method} is not allowed for this route`), {
          Allow: [...allowed].join(', '),
        });
        return;
      }

      if (route.auth !== 'none') {
        const expected = route.auth === 'agent' ? config.agentToken : config.runnerToken;
        const token = bearerToken(req);
        if (!token || !safeEqualString(token, expected)) {
          throw new HttpError(401, 'unauthorized', 'Missing or invalid bearer token');
        }
      }

      const params = {};
      if (route.pattern) {
        const match = route.pattern.exec(pathname);
        try {
          params[route.param] = decodeURIComponent(match[1]);
        } catch {
          throw new HttpError(400, 'validation_error', 'Invalid path parameter encoding');
        }
      }

      let body = {};
      if (req.method === 'POST' || req.method === 'PUT' || req.method === 'PATCH') {
        body = await readJsonBody(req, config.limits.bodyBytes);
      }

      const result = await route.handler({ req, res, body, params, pathname });
      sendJson(req, res, result?.status ?? 200, result?.body ?? { ok: true }, result?.headers);
    } catch (err) {
      if (err instanceof HttpError) {
        errorCode = err.code;
        const headers = err.status === 401 ? { 'WWW-Authenticate': 'Bearer' } : undefined;
        if (!res.headersSent) sendJson(req, res, err.status, errorBody(err.code, err.message), headers);
        else {
          try {
            res.end();
          } catch {
            /* ignore */
          }
        }
      } else {
        errorCode = 'internal_error';
        logger.error('http.internal_error', {
          rid: requestId,
          method: req.method,
          path: pathname.slice(0, 200),
          message: err?.message || String(err),
          stack: String(err?.stack || '').split('\n').slice(0, 6).join(' | '),
        });
        if (!res.headersSent) sendJson(req, res, 500, errorBody('internal_error', 'Internal server error'));
        else {
          try {
            res.end();
          } catch {
            /* ignore */
          }
        }
      }
    } finally {
      const status = res.statusCode || 500;
      const level = status >= 500 ? 'error' : status >= 400 ? 'warn' : isRead ? 'debug' : 'info';
      const fields = {
        rid: requestId,
        method: req.method,
        path: pathname.slice(0, 200),
        status,
        ms: Date.now() - started,
        ip: clientIp(req),
      };
      if (errorCode) fields.code = errorCode;
      logger.log(level, 'http.request', fields);
    }
  }

  return function requestListener(req, res) {
    handleRequest(req, res).catch((err) => {
      logger.error('http.unhandled', { message: err?.message || String(err) });
      try {
        if (!res.headersSent) sendJson(req, res, 500, errorBody('internal_error', 'Internal server error'));
        else res.end();
      } catch {
        /* ignore */
      }
    });
  };
}
