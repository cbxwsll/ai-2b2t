#!/usr/bin/env node
// ai-2b2t cloud hub entry point.
// Usage: node hub.mjs [--check] [--help]
// Config comes from environment (see deploy/hub.env.template / README.md).

import http from 'node:http';
import { describeConfig, loadConfig, loadSeedFile } from './src/config.mjs';
import { Logger } from './src/logger.mjs';
import { Store } from './src/store.mjs';
import { RunnerRelay } from './src/relay.mjs';
import { createApp } from './src/app.mjs';

const USAGE = `ai-2b2t hub

Usage:
  node hub.mjs             start the hub (HTTP on AI2B2T_HOST:AI2B2T_PORT)
  node hub.mjs --check     validate environment + seed file, print a safe summary
  node hub.mjs --help      show this help

Required environment:
  AI2B2T_AGENT_TOKEN   bearer token for agent (plugin) REST calls
  AI2B2T_RUNNER_TOKEN  bearer token for the runner (REST config + WS)
  AI2B2T_STATE_KEY     key material for AES-256-GCM account password encryption

Optional environment:
  AI2B2T_HOST (127.0.0.1)  AI2B2T_PORT (8791)  AI2B2T_ROOT (parent of cloud/)
  AI2B2T_DATA_DIR (<root>/data)  AI2B2T_LOG_DIR (<root>/logs)
  AI2B2T_SEED_FILE (<root>/seed.json)  AI2B2T_HUB_NAME (ai2b2t-hub)
  AI2B2T_WS_IDLE_TIMEOUT_MS (120000)  AI2B2T_LOG_STDOUT (1; 0 disables stdout)

Secrets are never printed. Logs go to stdout (journal) and <logDir>/hub.log.
`;

const args = process.argv.slice(2);
if (args.includes('--help') || args.includes('-h')) {
  process.stdout.write(USAGE);
  process.exit(0);
}

let config;
try {
  config = loadConfig(process.env);
} catch (err) {
  process.stderr.write(`ai2b2t-hub: configuration error: ${err.message}\n`);
  process.exit(2);
}

if (args.includes('--check')) {
  let seedAccounts = [];
  try {
    seedAccounts = loadSeedFile(config.seedFile, (warn) => {
      process.stderr.write(`ai2b2t-hub: seed warning: ${warn.message}\n`);
    });
  } catch (err) {
    process.stderr.write(`ai2b2t-hub: seed file problem: ${err.message}\n`);
    process.exit(1);
  }
  process.stdout.write(`${JSON.stringify(describeConfig(config, seedAccounts), null, 2)}\n`);
  process.exit(0);
}

const logger = new Logger({ logDir: config.logDir, stdout: config.logStdout });
logger.addSecrets([config.agentToken, config.runnerToken, config.stateKey]);

let seedAccounts = [];
try {
  seedAccounts = loadSeedFile(config.seedFile, (warn) => logger.warn('seed.invalid_entry', warn));
} catch (err) {
  logger.warn('seed.load_failed', { file: config.seedFile, message: err.message });
}
for (const account of seedAccounts) logger.addSecret(account.password);

let store;
let relay;
let server;

try {
  store = new Store({
    dataDir: config.dataDir,
    stateKey: config.stateKey,
    seedAccounts,
    logger,
    limits: config.limits,
  });
  relay = new RunnerRelay({ config, store, logger });
  const app = createApp({ config, store, relay, logger });

  server = http.createServer(app);
  // Request/response timeouts: long RPC waits are response-side, so a 30 s
  // request-receive timeout does not cut them off. Keepalive is longer than
  // the proxy's typical idle timeout to avoid stale upstream reuse races.
  server.requestTimeout = 30000;
  server.headersTimeout = 66000;
  server.keepAliveTimeout = 65000;

  server.on('upgrade', (req, socket, head) => {
    socket.on('error', () => {
      /* ws layer reports real errors; avoid unhandled socket error */
    });
    try {
      relay.handleUpgrade(req, socket, head);
    } catch (err) {
      logger.warn('ws.upgrade_handler_error', { message: err?.message || String(err) });
      try {
        socket.destroy();
      } catch {
        /* ignore */
      }
    }
  });

  server.on('clientError', (err, socket) => {
    if (!socket || socket.destroyed) return;
    if (!socket.writable || err.code === 'ECONNRESET') {
      socket.destroy();
      return;
    }
    try {
      socket.end(
        'HTTP/1.1 400 Bad Request\r\n' +
          'Content-Type: application/json; charset=utf-8\r\n' +
          'Connection: close\r\n' +
          'Cache-Control: no-store\r\n' +
          '\r\n' +
          '{"ok":false,"error":{"code":"bad_request","message":"Malformed HTTP request"}}',
      );
    } catch {
      socket.destroy();
    }
  });

  server.on('error', (err) => {
    logger.error('http.server_error', { code: err.code, message: err.message });
    process.exit(1);
  });

  server.listen(config.port, config.host, () => {
    const address = server.address();
    logger.info('hub.listening', {
      service: config.service,
      version: config.version,
      host: config.host,
      port: typeof address === 'object' && address ? address.port : config.port,
      dataDir: config.dataDir,
      logDir: config.logDir,
      accounts: store.listPublicAccounts().length,
      runnerOnline: relay.isOnline(),
      node: process.version,
    });
  });
} catch (err) {
  logger.error('hub.startup_failed', { message: err?.message || String(err) });
  process.exit(1);
}

// ---------------------------------------------------------------- shutdown

let shuttingDown = false;

function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info('hub.shutdown', { signal });
  try {
    relay.shutdown();
  } catch (err) {
    logger.error('hub.shutdown_relay_error', { message: err?.message || String(err) });
  }
  try {
    store.failPending({ code: 'hub_shutdown', message: 'Hub is shutting down before the request was answered' });
  } catch (err) {
    logger.error('hub.shutdown_jobs_error', { message: err?.message || String(err) });
  }
  try {
    store.flush();
  } catch (err) {
    logger.error('hub.shutdown_flush_error', { message: err?.message || String(err) });
  }

  const force = setTimeout(() => {
    logger.warn('hub.force_exit', { afterMs: 3000 });
    process.exit(0);
  }, 3000);
  force.unref();

  server.close(() => {
    logger.info('hub.stopped', {});
    process.exit(0);
  });
  const drain = setTimeout(() => {
    try {
      server.closeAllConnections?.();
    } catch {
      /* ignore */
    }
  }, 500);
  drain.unref();
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

process.on('uncaughtException', (err) => {
  try {
    logger.error('hub.uncaught_exception', {
      message: err?.message || String(err),
      stack: String(err?.stack || '').split('\n').slice(0, 8).join(' | '),
    });
  } catch {
    /* ignore */
  }
  process.exit(1);
});

process.on('unhandledRejection', (reason) => {
  try {
    logger.error('hub.unhandled_rejection', {
      message: reason instanceof Error ? reason.message : String(reason),
    });
  } catch {
    /* ignore */
  }
  process.exit(1);
});
