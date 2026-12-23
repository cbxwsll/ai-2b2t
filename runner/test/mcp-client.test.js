// Tests for runner/src/mcp-client.js against the fake Streamable-HTTP MCP
// server (both SSE and JSON response modes).

import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';

import { McpClient, McpError } from '../src/mcp-client.js';
import { createFakeMcpServer } from './fixtures/fake-mcp-server.mjs';

const TOKEN = 'test-token-7f3a9c2e5b1d4a6f';
const FAST = { timeoutMs: 3000, connectTimeoutMs: 3000 };

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function withFixture(options, fn) {
  const server = await createFakeMcpServer({ token: TOKEN, ...options });
  const clients = [];
  const makeClient = (overrides = {}) => {
    const client = new McpClient({ port: server.port, token: TOKEN, ...FAST, ...overrides });
    clients.push(client);
    return client;
  };
  try {
    return await fn({ server, makeClient });
  } finally {
    for (const client of clients) await client.close().catch(() => {});
    await server.close().catch(() => {});
  }
}

async function getFreePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

/** Minimal MCP server that accepts initialize+initialized but 404s every other request. */
async function startAlwaysRejectingServer() {
  let counter = 0;
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      let body = {};
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      } catch {
        body = {};
      }
      const method = body.method;
      if (method === 'initialize') {
        const sessionId = `stale-${++counter}`;
        const payload = JSON.stringify({
          jsonrpc: '2.0',
          id: body.id,
          result: {
            protocolVersion: '2025-06-18',
            capabilities: { tools: {} },
            serverInfo: { name: 'always-rejecting', version: '1.0.0' },
          },
        });
        res.writeHead(200, {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(payload),
          'mcp-session-id': sessionId,
        });
        res.end(payload);
        return;
      }
      if (method === 'notifications/initialized') {
        res.writeHead(202, { 'Content-Length': '0' });
        res.end();
        return;
      }
      const payload = JSON.stringify({
        jsonrpc: '2.0',
        id: body.id === undefined ? null : body.id,
        error: { code: -32001, message: 'Session not found' },
      });
      res.writeHead(404, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) });
      res.end(payload);
    });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return {
    port: server.address().port,
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      }),
  };
}

function expectMcpError(code, extra = {}) {
  return (err) => {
    assert.ok(err instanceof McpError, `expected McpError, got ${err && err.name}: ${err && err.message}`);
    assert.equal(err.code, code, `unexpected code (message: ${err.message})`);
    if (extra.status !== undefined) assert.equal(err.status, extra.status);
    if (extra.messageIncludes) {
      for (const part of [].concat(extra.messageIncludes)) {
        assert.ok(err.message.includes(part), `message should include ${JSON.stringify(part)}: ${err.message}`);
      }
    }
    return true;
  };
}

// ---------------------------------------------------------------------------

test('SSE mode: connect() handshakes, is idempotent, and later requests use the session', async () => {
  await withFixture(
    {
      responseMode: 'sse',
      handler: (name, args) => ({ success: true, data: { name, args }, message: null }),
    },
    async ({ server, makeClient }) => {
      const client = makeClient();
      assert.equal(client.endpoint, `http://127.0.0.1:${server.port}/mcp`);
      assert.equal(client.connected, false);

      const info = await client.connect();
      assert.equal(typeof info.sessionId, 'string');
      assert.ok(info.sessionId.length > 0);
      assert.equal(info.protocolVersion, '2025-06-18');
      assert.equal(info.serverInfo.name, 'fake-mcc-mcp');
      assert.deepEqual(info.capabilities, { tools: {} });
      assert.equal(client.connected, true);
      assert.equal(client.sessionId, info.sessionId);

      // Idempotent: second connect does not re-initialize.
      const again = await client.connect();
      assert.equal(again.sessionId, info.sessionId);

      // Concurrent connect calls share one handshake.
      await Promise.all([client.connect(), client.connect()]);
      assert.equal(server.calls.filter((c) => c.method === 'initialize').length, 1);
      assert.equal(server.calls.filter((c) => c.method === 'notifications/initialized').length, 1);

      const result = await client.callTool('mcc_player_state');
      assert.deepEqual(result, { ok: true, data: { name: 'mcc_player_state', args: {} }, message: null });

      // initialize has no session; everything after it carries the session that
      // the fake server enforces on every later request.
      const afterInit = server.calls.filter((c) => c.method !== 'initialize');
      assert.ok(afterInit.length >= 3, 'expected initialized, tools/list and tools/call');
      for (const call of afterInit) assert.equal(call.sessionId, info.sessionId, `${call.method} session`);
      assert.ok(afterInit.every((c) => c.method === 'notifications/initialized' || c.sessionId === info.sessionId));

      const toolCall = server.calls.find((c) => c.method === 'tools/call');
      assert.equal(toolCall.name, 'mcc_player_state');
      assert.deepEqual(toolCall.args, {});
    },
  );
});

test('JSON mode: connect(), tools/list and tools/call work with application/json responses', async () => {
  await withFixture(
    {
      responseMode: 'json',
      handler: () => ({ success: true, data: { mode: 'json' }, message: 'ok' }),
    },
    async ({ server, makeClient }) => {
      const client = makeClient();
      const info = await client.connect();
      assert.ok(info.sessionId);
      const result = await client.callTool('mcc_player_state');
      assert.deepEqual(result, { ok: true, data: { mode: 'json' }, message: 'ok' });
      assert.equal(server.calls.filter((c) => c.method === 'tools/list').length, 1);
      assert.equal(server.calls.filter((c) => c.method === 'tools/call').length, 1);
    },
  );
});

test('callTool(): unwraps a successful MccMcpResult', async () => {
  await withFixture(
    {
      responseMode: 'json',
      handler: () => ({
        success: true,
        data: { health: 20, nested: { list: [1, 2, 3] } },
        message: 'player is healthy',
      }),
    },
    async ({ makeClient }) => {
      const client = makeClient();
      const result = await client.callTool('mcc_player_state');
      assert.deepEqual(result, {
        ok: true,
        data: { health: 20, nested: { list: [1, 2, 3] } },
        message: 'player is healthy',
      });
    },
  );
});

test('callTool(): maps MCC failures, isError results and JSON-RPC errors to McpError', async () => {
  await withFixture({ responseMode: 'json' }, async ({ server, makeClient }) => {
    const client = makeClient();
    await client.connect();

    server.setHandler(() => ({
      success: false,
      errorCode: 'not_connected',
      message: 'Not connected to a server',
      data: { reason: 'not_in_game' },
    }));
    await assert.rejects(
      client.callTool('mcc_player_state'),
      expectMcpError('not_connected', { messageIncludes: 'Not connected to a server' }),
    );
    // The failed result data is preserved on the error.
    const err = await client.callTool('mcc_player_state').then(
      () => null,
      (e) => e,
    );
    assert.equal(err.data.reason, 'not_in_game');

    server.setHandler(() => ({ success: false, message: 'no error code supplied' }));
    await assert.rejects(
      client.callTool('mcc_player_state'),
      expectMcpError('mcc_tool_failed', { messageIncludes: 'no error code supplied' }),
    );

    server.setHandler(() => ({ content: [{ type: 'text', text: 'tool exploded' }], isError: true }));
    await assert.rejects(
      client.callTool('mcc_player_state'),
      expectMcpError('mcp_tool_error', { messageIncludes: 'tool exploded' }),
    );

    server.setHandler(() => {
      throw new Error('handler exploded');
    });
    await assert.rejects(
      client.callTool('mcc_player_state'),
      expectMcpError('mcp_error', { messageIncludes: ['handler exploded', '-32603'] }),
    );
  });
});

test('connect(): 401 maps to mcp_unauthorized, does not retry, and never logs the token', async () => {
  const logs = [];
  await withFixture({ responseMode: 'sse' }, async ({ server, makeClient }) => {
    const client = makeClient({
      token: 'wrong-token-value',
      connectTimeoutMs: 3000,
      timeoutMs: 1000,
      log: (message) => logs.push(String(message)),
    });
    const started = Date.now();
    const err = await client.connect().then(
      () => null,
      (e) => e,
    );
    const elapsed = Date.now() - started;
    assert.ok(err instanceof McpError);
    assert.equal(err.code, 'mcp_unauthorized');
    assert.equal(err.status, 401);
    assert.match(err.message, /HTTP 401/);
    assert.ok(!err.message.includes('wrong-token-value'), 'error must not leak the token');
    assert.ok(elapsed < 1500, `401 must not be retried for the whole connect budget (${elapsed}ms)`);

    const logText = logs.join('\n');
    assert.ok(!logText.includes('wrong-token-value'), 'debug log must not contain the token');
    assert.ok(!logText.includes(TOKEN), 'debug log must not contain the token');
    assert.equal(client.connected, false);
    assert.equal(server.calls.filter((c) => c.method === 'initialize').length, 0);
  });
});

test('callTool(): normalizes arg keys against inputSchema (text -> Text, and Text -> text)', async () => {
  // Default tools: mcc_send_chat advertises `Text`.
  await withFixture(
    {
      responseMode: 'json',
      handler: (name, args) => ({ success: true, data: { args }, message: null }),
    },
    async ({ server, makeClient }) => {
      const client = makeClient();
      const upper = await client.callTool('mcc_send_chat', { text: 'hello 2b2t', extra: 1 });
      assert.deepEqual(upper.data.args, { Text: 'hello 2b2t', extra: 1 }, 'text should be mapped to Text');
      assert.deepEqual(server.calls.filter((c) => c.method === 'tools/call')[0].args, {
        Text: 'hello 2b2t',
        extra: 1,
      });

      // Exact match wins and is passed through; case-insensitive match too.
      const exact = await client.callTool('mcc_send_chat', { Text: 'exact', TEXT: 'ignored' });
      assert.deepEqual(exact.data.args, { Text: 'exact' });
      const mixed = await client.callTool('mcc_send_chat', { TeXt: 'mixed case' });
      assert.deepEqual(mixed.data.args, { Text: 'mixed case' });

      // tools/list is fetched once and cached across calls.
      assert.equal(server.calls.filter((c) => c.method === 'tools/list').length, 1);
    },
  );

  // Tool schema with lowercase names: PascalCase/upper-case caller keys map down.
  await withFixture(
    {
      responseMode: 'json',
      tools: [
        {
          name: 'mcc_lower_case',
          inputSchema: {
            type: 'object',
            properties: { text: { type: 'string' }, enabled: { type: 'boolean' } },
          },
        },
      ],
      handler: (name, args) => ({ success: true, data: { args }, message: null }),
    },
    async ({ makeClient }) => {
      const client = makeClient();
      const result = await client.callTool('mcc_lower_case', { Text: 'down', Enabled: true, unknownKey: 'kept' });
      assert.deepEqual(result.data.args, { text: 'down', enabled: true, unknownKey: 'kept' });
    },
  );
});

test('callTool(): on session expiry (404) resets, reconnects and retries once', async () => {
  await withFixture(
    {
      responseMode: 'sse',
      handler: (name, args) => ({ success: true, data: { args }, message: null }),
    },
    async ({ server, makeClient }) => {
      const client = makeClient();
      const first = await client.connect();
      await client.callTool('mcc_move_to', { x: 1, y: 64, z: 2 });
      const callsBefore = server.calls.filter((c) => c.method === 'tools/call').length;

      // Drop the session: the next tools/call gets 404.
      assert.equal(server.expireSessions(), 1);
      const result = await client.callTool('mcc_move_to', { x: 4, y: 65, z: 6 });
      assert.deepEqual(result, { ok: true, data: { args: { x: 4, y: 65, z: 6 } }, message: null });

      assert.notEqual(client.sessionId, first.sessionId);
      assert.equal(server.calls.filter((c) => c.method === 'initialize').length, 2);
      assert.equal(server.calls.filter((c) => c.method === 'notifications/initialized').length, 2);
      assert.equal(server.calls.filter((c) => c.method === 'tools/call').length, callsBefore + 1);
      // The retried call used the new session.
      const lastCall = server.calls.filter((c) => c.method === 'tools/call').at(-1);
      assert.equal(lastCall.sessionId, client.sessionId);
    },
  );
});

test('callTool(): keeps failing after reconnect -> throws mcp_unavailable', async () => {
  const rejecting = await startAlwaysRejectingServer();
  const client = new McpClient({ port: rejecting.port, token: TOKEN, ...FAST });
  try {
    await assert.rejects(
      client.callTool('mcc_player_state'),
      expectMcpError('mcp_unavailable', { messageIncludes: 'MCP session' }),
    );
    // A fresh handshake may still have succeeded (the server accepts sessions
    // but rejects every request); the call itself must surface mcp_unavailable.
  } finally {
    await client.close();
    await rejecting.close();
  }
});

test('connect(): unreachable port maps to mcp_unavailable within connectTimeoutMs', async () => {
  const port = await getFreePort();
  const client = new McpClient({ port, token: TOKEN, timeoutMs: 500, connectTimeoutMs: 700 });
  const started = Date.now();
  const err = await client.connect().then(
    () => null,
    (e) => e,
  );
  const elapsed = Date.now() - started;
  assert.ok(err instanceof McpError, `expected McpError, got ${err}`);
  assert.equal(err.code, 'mcp_unavailable', `unexpected code: ${err.code} (${err.message})`);
  assert.match(err.message, /unreachable/i);
  assert.ok(elapsed >= 400, `should retry for most of the budget (${elapsed}ms)`);
  assert.ok(elapsed < 2500, `connect must give up near connectTimeoutMs (${elapsed}ms)`);
  assert.equal(client.connected, false);
});

test('callTool(): request timeout maps to mcp_timeout', async () => {
  const server = await createFakeMcpServer({
    token: TOKEN,
    responseMode: 'json',
    handler: async () => {
      await sleep(500);
      return { success: true, data: null };
    },
  });
  const client = new McpClient({ port: server.port, token: TOKEN, ...FAST });
  try {
    const started = Date.now();
    const err = await client.callTool('mcc_slow_tool', {}, { timeoutMs: 120 }).then(
      () => null,
      (e) => e,
    );
    const elapsed = Date.now() - started;
    assert.ok(err instanceof McpError);
    assert.equal(err.code, 'mcp_timeout');
    assert.match(err.message, /timed out after 120 ms/);
    assert.ok(elapsed < 450, `timeout should fire promptly (${elapsed}ms)`);
  } finally {
    await client.close();
    await server.close();
    await sleep(450); // let the fake handler finish so the run is clean
  }
});

test('callTool(): stops reading an SSE stream as soon as the matching id arrives', async () => {
  const server = await createFakeMcpServer({
    token: TOKEN,
    responseMode: 'sse',
    keepSseOpenMs: 1200,
    handler: () => ({ success: true, data: { streamed: true }, message: null }),
  });
  const client = new McpClient({ port: server.port, token: TOKEN, timeoutMs: 600, connectTimeoutMs: 2000 });
  try {
    const started = Date.now();
    const result = await client.callTool('mcc_player_state');
    const elapsed = Date.now() - started;
    assert.deepEqual(result, { ok: true, data: { streamed: true }, message: null });
    assert.ok(elapsed < 600, `client must not wait for the SSE stream to close (${elapsed}ms)`);
  } finally {
    await client.close();
    await server.close();
  }
});

test('callTool(): joins text content and falls back to structuredContent / plain text', async () => {
  await withFixture(
    {
      responseMode: 'json',
      handler: (name) => {
        if (name === 'mcc_multi_text') {
          return {
            content: [
              { type: 'text', text: 'line one' },
              { type: 'text', text: 'line two' },
            ],
          };
        }
        if (name === 'mcc_structured_only') {
          return { content: [], structuredContent: { success: true, data: { a: 1 }, message: 'structured' } };
        }
        if (name === 'mcc_structured_error') {
          return { content: [], structuredContent: { success: false, errorCode: 'feature_disabled', message: 'nope' } };
        }
        if (name === 'mcc_plain_text') return 'just some text';
        if (name === 'mcc_plain_json') {
          return { content: [{ type: 'text', text: JSON.stringify({ x: 1, y: [2, 3] }) }] };
        }
        return { success: true, data: null };
      },
    },
    async ({ makeClient }) => {
      const client = makeClient();
      assert.deepEqual(await client.callTool('mcc_multi_text'), {
        ok: true,
        data: 'line one\nline two',
        message: null,
      });
      assert.deepEqual(await client.callTool('mcc_structured_only'), {
        ok: true,
        data: { a: 1 },
        message: 'structured',
      });
      await assert.rejects(
        client.callTool('mcc_structured_error'),
        expectMcpError('feature_disabled', { messageIncludes: 'nope' }),
      );
      assert.deepEqual(await client.callTool('mcc_plain_text'), {
        ok: true,
        data: 'just some text',
        message: null,
      });
      assert.deepEqual(await client.callTool('mcc_plain_json'), {
        ok: true,
        data: { x: 1, y: [2, 3] },
        message: null,
      });
    },
  );
});

test('listTools(): returns the raw tools array and caches it', async () => {
  const customTools = [
    {
      name: 'mcc_alpha',
      description: 'alpha',
      inputSchema: { type: 'object', properties: { alpha: { type: 'string' } } },
    },
  ];
  await withFixture({ responseMode: 'sse', tools: customTools }, async ({ server, makeClient }) => {
    const client = makeClient();
    const tools = await client.listTools();
    assert.deepEqual(tools, customTools);
    const again = await client.listTools();
    assert.deepEqual(again, customTools);
    assert.equal(server.calls.filter((c) => c.method === 'tools/list').length, 1);
  });
});

test('reset() drops the session/tool cache and allows a fresh handshake; close() is terminal', async () => {
  await withFixture({ responseMode: 'json' }, async ({ server, makeClient }) => {
    const client = makeClient();
    const first = await client.connect();
    assert.equal((await client.listTools()).length > 0, true);

    client.reset();
    assert.equal(client.connected, false);
    assert.equal(client.sessionId, null);

    const second = await client.connect();
    assert.notEqual(second.sessionId, first.sessionId);
    await client.listTools();
    assert.equal(server.calls.filter((c) => c.method === 'initialize').length, 2);
    assert.equal(server.calls.filter((c) => c.method === 'tools/list').length, 2);

    await client.close();
    assert.equal(client.connected, false);
    await assert.rejects(client.connect(), expectMcpError('mcp_unavailable', { messageIncludes: 'closed' }));
    await assert.rejects(client.callTool('mcc_player_state'), expectMcpError('mcp_unavailable', { messageIncludes: 'closed' }));
  });
});
