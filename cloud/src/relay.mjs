// Runner WebSocket relay for the ai-2b2t hub.
//
// Endpoint: /ws/runner?token=<runnerToken> (or Authorization: Bearer <runnerToken>).
// Single active connection; a new authenticated connection replaces the old one
// (old socket receives {type:"replaced"} and is closed with code 4001).
//
// Hub -> runner: {type:"request", id, method, params}, {type:"replaced"}
// Runner -> hub: hello, state, response, event (per contract/protocol.md)
//
// Jobs are created in the store before forwarding; the hub matches late
// responses strictly by request id. Pending jobs are failed when the runner
// disconnects / is replaced or the hub shuts down.

import { WebSocketServer } from 'ws';
import { safeEqualString } from './crypto.mjs';
import { normalizeErrorPayload } from './errors.mjs';
import { LIMITS, isPlainObject, normalizeRunnerInfo } from './validate.mjs';

const WS_OPEN = 1;
const MAX_SHUTDOWN_GRACE_MS = 1000;
const MAX_CLOSE_GRACE_MS = 1000;
const BACKPRESSURE_LIMIT = 8 * 1024 * 1024;

function statusText(status) {
  const map = {
    400: 'Bad Request',
    401: 'Unauthorized',
    404: 'Not Found',
    405: 'Method Not Allowed',
    426: 'Upgrade Required',
    503: 'Service Unavailable',
  };
  return map[status] || 'Error';
}

function rejectUpgrade(socket, status, code, message, extraHeaders = '') {
  const body = JSON.stringify({ ok: false, error: { code, message } });
  const response =
    `HTTP/1.1 ${status} ${statusText(status)}\r\n` +
    'Content-Type: application/json; charset=utf-8\r\n' +
    `Content-Length: ${Buffer.byteLength(body)}\r\n` +
    'Cache-Control: no-store\r\n' +
    'X-Content-Type-Options: nosniff\r\n' +
    `${extraHeaders}` +
    'Connection: close\r\n' +
    '\r\n' +
    body;
  try {
    if (socket.writable) socket.end(response);
    else socket.destroy();
  } catch {
    try {
      socket.destroy();
    } catch {
      /* ignore */
    }
  }
}

export class RunnerRelay {
  constructor({ config, store, logger }) {
    this.config = config;
    this.store = store;
    this.logger = logger;
    this.conn = null; // { id, ws, connectedAt, lastMessageAt, hello, remote }
    this.seq = 0;
    this.waiters = new Map(); // jobId -> { resolve, timer }
    this.events = []; // recent runner events, newest first
    this.stopping = false;

    this.wss = new WebSocketServer({
      noServer: true,
      clientTracking: false,
      perMessageDeflate: false,
      maxPayload: config.limits?.wsMessageBytes ?? LIMITS.wsMessageBytes,
    });
    this.wss.on('error', (err) => this.logger?.warn('ws.server_error', { message: err.message }));

    this._idleTimer = setInterval(() => this._checkIdle(), 15000);
    this._idleTimer.unref?.();
  }

  isOnline() {
    return !!this.conn && this.conn.ws.readyState === WS_OPEN;
  }

  runnerName() {
    return this.conn?.hello?.name || this.conn?.name || null;
  }

  // ------------------------------------------------------------ upgrade/auth

  handleUpgrade(req, socket, head) {
    let url;
    try {
      url = new URL(req.url, 'http://localhost');
    } catch {
      rejectUpgrade(socket, 400, 'bad_request', 'Invalid request URL');
      return;
    }
    const remote = this._remoteOf(req, socket);
    if (url.pathname !== '/ws/runner') {
      rejectUpgrade(socket, 404, 'not_found', 'Unknown WebSocket path');
      return;
    }
    const token = this._tokenOf(req, url);
    if (!token || !safeEqualString(token, this.config.runnerToken)) {
      this.logger?.warn('runner.ws_auth_failed', { remote });
      rejectUpgrade(socket, 401, 'unauthorized', 'Missing or invalid runner token', 'WWW-Authenticate: Bearer\r\n');
      return;
    }
    if (this.stopping) {
      rejectUpgrade(socket, 503, 'shutting_down', 'Hub is shutting down');
      return;
    }
    try {
      this.wss.handleUpgrade(req, socket, head, (ws) => {
        this.attach(ws, { remote });
      });
    } catch (err) {
      this.logger?.warn('runner.upgrade_failed', { remote, message: err.message });
      try {
        socket.destroy();
      } catch {
        /* ignore */
      }
    }
  }

  _remoteOf(req, socket) {
    const xff = req.headers['x-forwarded-for'];
    const first = typeof xff === 'string' ? xff.split(',')[0].trim() : '';
    return first || req.socket?.remoteAddress || socket?.remoteAddress || 'unknown';
  }

  _tokenOf(req, url) {
    const fromQuery = url.searchParams.get('token');
    if (fromQuery) return fromQuery;
    const header = req.headers['authorization'];
    if (typeof header === 'string') {
      const match = /^Bearer\s+(.+)$/i.exec(header.trim());
      if (match) return match[1].trim();
    }
    return null;
  }

  // ------------------------------------------------------------ connection lifecycle

  attach(ws, { remote = 'unknown' } = {}) {
    const now = new Date().toISOString();
    const conn = {
      id: ++this.seq,
      ws,
      connectedAt: now,
      lastMessageAt: Date.now(),
      hello: null,
      remote,
    };
    const old = this.conn;
    if (old && old !== conn) {
      this.logger?.warn('runner.replaced', { oldConnId: old.id, newConnId: conn.id });
      this._send(old.ws, { type: 'replaced' });
      this._failAllPending({
        code: 'runner_replaced',
        message: 'A new runner connection replaced the previous one before the request was answered',
      });
      try {
        old.ws.close(4001, 'replaced');
      } catch {
        /* ignore */
      }
      const timer = setTimeout(() => {
        try {
          old.ws.terminate();
        } catch {
          /* ignore */
        }
      }, MAX_CLOSE_GRACE_MS);
      timer.unref?.();
    }

    this.conn = conn;
    this.store.markRunnerConnected(now);
    this.logger?.info('runner.connected', { connId: conn.id, remote });

    ws.on('message', (data, isBinary) => this._onMessage(conn, data, isBinary));
    ws.on('close', (code, reason) => this._onClose(conn, code, reason));
    ws.on('error', (err) => this.logger?.warn('runner.ws_error', { connId: conn.id, message: err.message }));
  }

  _onClose(conn, code, reason) {
    if (this.conn !== conn) return; // replaced or already handled
    this.conn = null;
    const now = new Date().toISOString();
    let reasonText = '';
    try {
      reasonText = Buffer.isBuffer(reason) ? reason.toString('utf8') : String(reason ?? '');
    } catch {
      reasonText = '';
    }
    this.store.markRunnerOffline(now);
    this._failAllPending({ code: 'runner_offline', message: 'Runner disconnected before responding' });
    this.logger?.warn('runner.disconnected', {
      connId: conn.id,
      code: typeof code === 'number' ? code : null,
      reason: reasonText.slice(0, 120),
    });
  }

  shutdown() {
    if (this.stopping) return;
    this.stopping = true;
    clearInterval(this._idleTimer);
    const conn = this.conn;
    this.conn = null;
    this.store.markRunnerOffline(new Date().toISOString());
    this._failAllPending({ code: 'hub_shutdown', message: 'Hub is shutting down before the request was answered' });
    if (conn) {
      try {
        conn.ws.close(1001, 'hub shutting down');
      } catch {
        /* ignore */
      }
      const timer = setTimeout(() => {
        try {
          conn.ws.terminate();
        } catch {
          /* ignore */
        }
      }, MAX_SHUTDOWN_GRACE_MS);
      timer.unref?.();
      this.logger?.info('runner.shutdown_notified', { connId: conn.id });
    }
    try {
      this.wss.close();
    } catch {
      /* ignore */
    }
  }

  // ------------------------------------------------------------ inbound messages

  _onMessage(conn, data, isBinary) {
    if (this.conn !== conn) return; // message from a replaced socket
    conn.lastMessageAt = Date.now();
    if (isBinary) {
      this.logger?.warn('runner.binary_frame_ignored', { connId: conn.id });
      return;
    }
    let text;
    try {
      text = Buffer.isBuffer(data) ? data.toString('utf8') : String(data);
    } catch {
      return;
    }
    let msg;
    try {
      msg = JSON.parse(text);
    } catch {
      this.logger?.warn('runner.invalid_json', { connId: conn.id, bytes: text.length });
      return;
    }
    if (!isPlainObject(msg) || typeof msg.type !== 'string') {
      this.logger?.warn('runner.invalid_message', { connId: conn.id });
      return;
    }

    switch (msg.type) {
      case 'hello': {
        const info = normalizeRunnerInfo(msg.runner);
        conn.hello = info;
        conn.name = info.name;
        this.store.setRunnerHello(info, conn.connectedAt);
        this.logger?.info('runner.hello', {
          connId: conn.id,
          name: info.name,
          hostname: info.hostname,
          version: info.version,
        });
        break;
      }
      case 'state': {
        if (!isPlainObject(msg.state)) {
          this.logger?.warn('runner.invalid_state', { connId: conn.id });
          break;
        }
        if (!this.store.setRunnerState(msg.state)) {
          this.logger?.warn('runner.state_rejected', { connId: conn.id });
        }
        break;
      }
      case 'response': {
        this._handleResponse(conn, msg);
        break;
      }
      case 'event': {
        this._handleEvent(conn, msg);
        break;
      }
      default:
        this.logger?.debug('runner.unknown_message_type', { connId: conn.id, type: msg.type.slice(0, 40) });
    }
  }

  _handleResponse(conn, msg) {
    const id = typeof msg.id === 'string' ? msg.id : null;
    if (!id) {
      this.logger?.warn('runner.response_missing_id', { connId: conn.id });
      return;
    }
    const job = this.store.getJob(id);
    if (!job || job.status !== 'pending') {
      this.logger?.debug('runner.response_ignored', { connId: conn.id, jobId: id, known: !!job, status: job?.status });
      return;
    }
    if (msg.ok === true) {
      const result = msg.result === undefined ? null : msg.result;
      const done = this.store.completeJob(id, { status: 'done', result });
      if (!done) return;
      this.logger?.info('rpc.completed', { jobId: id, method: job.method, ok: true });
      this._resolveWaiter(id, { ok: true, result: done.result });
    } else if (msg.ok === false) {
      const error = normalizeErrorPayload(msg.error, 'runner_error', 'Runner reported an error');
      const failed = this.store.completeJob(id, { status: 'failed', error });
      if (!failed) return;
      this.logger?.info('rpc.completed', { jobId: id, method: job.method, ok: false, code: error.code });
      this._resolveWaiter(id, { ok: false, error });
    } else {
      this.logger?.warn('runner.response_invalid_ok', { connId: conn.id, jobId: id });
    }
  }

  _handleEvent(conn, msg) {
    if (!isPlainObject(msg.event)) {
      this.logger?.warn('runner.invalid_event', { connId: conn.id });
      return;
    }
    const event = msg.event;
    if (typeof event.kind !== 'string' || event.kind.length === 0 || event.kind.length > 40) {
      this.logger?.warn('runner.invalid_event_kind', { connId: conn.id });
      return;
    }
    let bytes;
    try {
      bytes = Buffer.byteLength(JSON.stringify(event));
    } catch {
      return;
    }
    if (bytes > LIMITS.eventBytes) {
      this.logger?.warn('runner.event_too_large', { connId: conn.id, kind: event.kind, bytes });
      return;
    }
    const entry = { receivedAt: new Date().toISOString(), ...event };
    this.events.unshift(entry);
    if (this.events.length > LIMITS.events) this.events.length = LIMITS.events;
    this.logger?.info('runner.event', {
      kind: event.kind,
      bytes,
      event: bytes <= 2000 ? entry : '[event omitted from journal: too large]',
    });
  }

  getEvents() {
    return this.events.map((e) => JSON.parse(JSON.stringify(e)));
  }

  // ------------------------------------------------------------ RPC

  /**
   * Forward an RPC to the connected runner and wait up to waitMs.
   * Resolves to {ok:true,result} | {ok:false,error} | {ok:true,pending:true,jobId}.
   * Never throws for normal runner states.
   */
  rpc(method, params, waitMs) {
    if (!this.isOnline()) {
      return Promise.resolve({
        ok: false,
        error: { code: 'runner_offline', message: 'No runner is connected' },
      });
    }
    if (this.store.countPending() >= LIMITS.maxPendingRpc) {
      return Promise.resolve({
        ok: false,
        error: { code: 'runner_busy', message: 'Too many unanswered runner requests; try again shortly' },
      });
    }
    const job = this.store.createJob(method);
    const sent = this._send(this.conn.ws, { type: 'request', id: job.id, method, params });
    if (!sent) {
      const error = { code: 'runner_offline', message: 'Runner connection is no longer writable' };
      this.store.failJob(job.id, error);
      return Promise.resolve({ ok: false, error });
    }
    this.logger?.info('rpc.forwarded', { jobId: job.id, method, waitMs });
    if (waitMs <= 0) {
      return Promise.resolve({ ok: true, pending: true, jobId: job.id });
    }
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.waiters.delete(job.id);
        this.logger?.info('rpc.pending', { jobId: job.id, method, waitedMs: waitMs });
        resolve({ ok: true, pending: true, jobId: job.id });
      }, waitMs);
      this.waiters.set(job.id, { resolve, timer });
    });
  }

  _resolveWaiter(jobId, payload) {
    const waiter = this.waiters.get(jobId);
    if (!waiter) return;
    clearTimeout(waiter.timer);
    this.waiters.delete(jobId);
    waiter.resolve(payload);
  }

  _failAllPending(error) {
    let failed;
    try {
      failed = this.store.failPending(error);
    } catch (err) {
      this.logger?.error('jobs.fail_pending_error', { message: err.message });
      failed = [];
    }
    for (const job of failed) this._resolveWaiter(job.id, { ok: false, error });
    return failed;
  }

  _send(ws, obj) {
    if (!ws || ws.readyState !== WS_OPEN) return false;
    try {
      if (ws.bufferedAmount > BACKPRESSURE_LIMIT) return false;
      ws.send(JSON.stringify(obj));
      return true;
    } catch (err) {
      this.logger?.warn('runner.send_failed', { message: err.message });
      return false;
    }
  }

  _checkIdle() {
    const conn = this.conn;
    if (!conn) return;
    const idleMs = Date.now() - conn.lastMessageAt;
    if (idleMs <= (this.config.wsIdleTimeoutMs ?? LIMITS.wsIdleTimeoutMs)) return;
    this.logger?.warn('runner.idle_timeout', { connId: conn.id, idleMs });
    try {
      conn.ws.close(4000, 'heartbeat timeout');
    } catch {
      /* ignore */
    }
    const timer = setTimeout(() => {
      try {
        conn.ws.terminate();
      } catch {
        /* ignore */
      }
    }, MAX_CLOSE_GRACE_MS);
    timer.unref?.();
  }
}
