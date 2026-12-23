/**
 * ai-2b2t: operate a headless 2b2t.xin Minecraft bot through the ai-2b2t cloud
 * hub and the PC runner. Host-only; registers 13 tools and one short system
 * prompt section. Activating the plugin does not contact the hub or start the
 * bot — only a tool call does.
 */

import os from 'node:os';
import z from '@deepseek-ai/schemastery';
import { DEFAULT_HUB_URL } from './src/hub.js';
import { createTools } from './src/tools.js';
import { SYSTEM_GUIDANCE, SYSTEM_SECTION_NAME, SYSTEM_SECTION_ORDER } from './src/guidance.js';

export const name = 'ai2b2t';
export const inject = ['tools', 'systemPrompt'];

// No token is embedded in the open-source build. Set it in the plugin
// configuration (Plugins -> ai2b2t); it is never returned by a tool.
const DEFAULT_AGENT_TOKEN = '';

export const Config = z.object({
  hubUrl: z.string().default(DEFAULT_HUB_URL)
    .description('Base URL of the ai-2b2t cloud hub. Default http://127.0.0.1:8791; set your own hub URL.'),
  agentToken: z.string().default(DEFAULT_AGENT_TOKEN)
    .description('Agent bearer token for the hub (hub.agentToken in ai-2b2t/.secrets/hub.json). Set this to the agentToken from your hub configuration.'),
  deviceName: z.string().default(os.hostname())
    .description('Name recorded as updatedBy on cloud plan and memory writes. Defaults to this PC\'s hostname.'),
  requestTimeoutMs: z.number().min(1000).max(600000).default(45000)
    .description('Per-request hub network timeout in milliseconds. Long RPC waits extend this automatically.'),
  macroTimeoutMs: z.number().min(1000).max(180000).default(120000)
    .description('Maximum time an ai2b2t_macro call waits before returning {pending:true, jobId}.'),
}).volatile();

function bounded(value, min, max, fallback) {
  const number = typeof value === 'number' ? value : Number.NaN;
  if (!Number.isFinite(number)) return fallback;
  return Math.min(max, Math.max(min, Math.round(number)));
}

export function apply(ctx, config = {}) {
  // The Config schema is volatile so the Plugins configuration page can edit
  // values live. Each tool call reads the current snapshot; never cache it.
  const readSettings = () => {
    const supplied = config && typeof config.get === 'function' ? config.get() : config;
    const value = supplied && typeof supplied === 'object' ? supplied : {};
    return {
      hubUrl: typeof value.hubUrl === 'string' && value.hubUrl.trim() ? value.hubUrl.trim() : DEFAULT_HUB_URL,
      agentToken: typeof value.agentToken === 'string' ? value.agentToken.trim() : '',
      deviceName: typeof value.deviceName === 'string' && value.deviceName.trim()
        ? value.deviceName.trim()
        : (os.hostname() || 'dsh'),
      requestTimeoutMs: bounded(value.requestTimeoutMs, 1000, 600000, 45000),
      macroTimeoutMs: bounded(value.macroTimeoutMs, 1000, 180000, 120000),
    };
  };

  for (const tool of createTools({ readSettings })) {
    ctx.effect(() => ctx.tools.register(tool), `ai2b2t: ${tool.name}`);
  }

  ctx.effect(() => ctx.systemPrompt.section({
    name: SYSTEM_SECTION_NAME,
    order: SYSTEM_SECTION_ORDER,
    text: SYSTEM_GUIDANCE,
    interpolate: false,
    retirement: 'The ai2b2t bot operating instructions no longer apply.',
  }), 'ai2b2t: usage guidance');
}
