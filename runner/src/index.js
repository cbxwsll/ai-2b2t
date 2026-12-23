#!/usr/bin/env node
// ai2b2t runner entrypoint.
//   node src/index.js [--config <path>]
// Environment: AI2B2T_RUNNER_CONFIG, AI2B2T_HUB_URL, AI2B2T_WS_URL,
// AI2B2T_WS_FALLBACK_URLS, AI2B2T_HUB_FALLBACK_URLS, AI2B2T_RUNNER_TOKEN.
import path from 'node:path';
import { loadConfig, defaultConfigPath, RUNNER_VERSION } from './config.js';
import { createLogger, Redactor, errorText } from './util.js';
import { Runner } from './runner.js';

function parseArgs(argv) {
  const out = { configPath: null, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--help' || a === '-h') out.help = true;
    else if (a === '--config' || a === '-c') {
      out.configPath = argv[++i] || null;
    } else if (a.startsWith('--config=')) {
      out.configPath = a.slice('--config='.length);
    }
  }
  return out;
}

const HELP = `ai2b2t runner v${RUNNER_VERSION}

Usage: node src/index.js [--config <path-to-runner.json>]

The runner connects out to the cloud hub over WebSocket, waits for RPCs, and
starts headless MCC clients only when told to by an RPC start. It never
starts accounts on its own.

Config: config/runner.json (or AI2B2T_RUNNER_CONFIG / --config).
Secrets are redacted from all logs. Logs are written to the configured logDir.
`;

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    process.stdout.write(HELP);
    return;
  }
  const config = await loadConfig({ configPath: args.configPath || defaultConfigPath() });
  const redactor = new Redactor([config.runnerToken]);
  const logger = createLogger({
    level: config.logLevel || 'info',
    file: path.join(config.logDir, 'runner.log'),
    redactor,
  });
  const runner = new Runner({ config, logger });

  let exiting = false;
  const stop = (signal) => {
    if (exiting) return;
    exiting = true;
    runner
      .shutdown(signal)
      .catch((err) => logger.error('shutdown failed:', errorText(err)))
      .finally(() => process.exit(0));
  };
  process.on('SIGINT', () => stop('SIGINT'));
  process.on('SIGTERM', () => stop('SIGTERM'));
  if (process.platform === 'win32') process.on('SIGBREAK', () => stop('SIGBREAK'));
  process.on('uncaughtException', (err) => {
    logger.error('uncaughtException (runner keeps running):', errorText(err));
  });
  process.on('unhandledRejection', (err) => {
    logger.error('unhandledRejection (runner keeps running):', errorText(err));
  });

  await runner.start();
}

main().catch((err) => {
  // Config load / startup failure: the logger may not exist yet.
  process.stderr.write(`ai2b2t runner failed to start: ${errorText(err)}\n`);
  process.exit(1);
});
