/** HTTP client and error normalization for the ai-2b2t cloud hub. */

export const DEFAULT_HUB_URL = 'http://127.0.0.1:8791';
export const FALLBACK_HUB_URL = 'http://127.0.0.1:8791';

/** Error with a stable code and an optional actionable hint for the model. */
export class Ai2b2tError extends Error {
  constructor(code, message, hint) {
    super(message);
    this.name = 'Ai2b2tError';
    this.code = code;
    if (hint) this.hint = hint;
  }
}

/** Actionable follow-up text for known hub/runner error codes. */
export function hintFor(code, settings = {}, status) {
  const hubUrl = typeof settings.hubUrl === 'string' ? settings.hubUrl : DEFAULT_HUB_URL;
  switch (code) {
    case 'runner_offline':
    case 'runner_disconnected':
    case 'no_runner':
      return 'The PC runner is not connected to the hub. Ask the user to start the ai-2b2t runner on the PC, confirm runnerOnline is true with ai2b2t_status, then retry. Do not retry in a loop.';
    case 'account_not_running':
    case 'account_offline':
    case 'not_running':
      return 'That bot account is not running. Only if the user asked for the bot to play, start it with ai2b2t_start (default primary), then retry.';
    case 'not_in_main':
      return 'The account is not in the main server yet. Check progress with ai2b2t_status or ai2b2t_observe until its phase is main, then retry.';
    case 'account_busy':
      return 'The account is busy with another job. Wait for it to finish, check ai2b2t_status, or cancel its macro with ai2b2t_macro {name:"stop"}.';
    case 'account_not_found':
    case 'account_disabled':
      return 'No such account, or it is disabled. Call ai2b2t_status or ai2b2t_accounts {action:"list"} to see valid roles, ids, and names. Only change accounts when the user asks.';
    case 'account_exists':
      return 'An account with that id already exists. Update the existing account by passing its exact id, or add a new one with a unique id.';
    case 'runner_busy':
      return 'The runner has too many unanswered requests. Wait a few seconds, check ai2b2t_status, then retry.';
    case 'hub_restarted':
      return 'The hub restarted before the runner replied, so the job was interrupted. Retry the original call; check ai2b2t_status first.';
    case 'memory_limit_exceeded':
      return 'Cloud memory is full (200 KiB). Delete obsolete keys with ai2b2t_memory {action:"delete", key:"..."} and retry.';
    case 'validation_error':
      return 'The hub rejected a value as invalid. Check the parameter types and limits in the tool description; do not resend the identical request.';
    case 'mcc_unavailable':
      return 'The bot is not ready for MCC tool calls yet (it may still be queueing or its tool server is down). Check ai2b2t_observe or ai2b2t_status until phase is main, then retry.';
    case 'mcc_timeout':
      return 'The MCC tool call timed out. Check ai2b2t_observe for the current state, then retry or simplify the action.';
    case 'cancelled':
      return 'The job was cancelled. Check ai2b2t_status for the account state.';
    case 'unknown_action':
      return 'The runner does not know that action. Use an action listed in the ai2b2t_action description, or action "mcp" with an MCC tool name.';
    case 'no_blocks_found':
      return 'No matching blocks were found in the search radius. Try a larger radius or a different block name.';
    case 'unauthorized':
    case 'forbidden':
    case 'invalid_token':
      return 'The hub rejected the agent token. Check the agentToken in the ai2b2t plugin configuration against hub.agentToken in ai-2b2t/.secrets/hub.json.';
    case 'not_found':
      return `The hub endpoint was not found at ${hubUrl}. The hub may not be deployed yet, or hubUrl may be wrong. Check hubUrl, or set hubUrl to ${FALLBACK_HUB_URL} if the HTTPS route is unavailable.`;
    case 'job_not_found':
      return 'No job with that id. Call ai2b2t_job without a jobId to list recent jobs.';
    case 'hub_timeout':
      return 'The hub or relay is slow. Retry ai2b2t_status to confirm the hub is reachable; if a long request already returned a pending jobId, poll it with ai2b2t_job.';
    case 'hub_unreachable':
      return unreachableHint(settings);
    case 'rate_limited':
      return 'The hub is rate-limiting requests. Wait a few seconds, then retry.';
    default:
      if (status === 404) {
        return `The hub endpoint was not found at ${hubUrl}. The hub may not be deployed yet, or hubUrl may be wrong. Check hubUrl, or set hubUrl to ${FALLBACK_HUB_URL} if the HTTPS route is unavailable.`;
      }
      if (status === 401 || status === 403) {
        return 'The hub rejected the agent token. Check the agentToken in the ai2b2t plugin configuration against hub.agentToken in ai-2b2t/.secrets/hub.json.';
      }
      return undefined;
  }
}

export function unreachableHint(settings = {}) {
  if (settings.hubUrl === FALLBACK_HUB_URL) {
    return 'Check this PC\'s network and that the hub server is running, then retry ai2b2t_status.';
  }
  return `Check this PC's network and retry ai2b2t_status. If the HTTPS route is unavailable, set hubUrl to ${FALLBACK_HUB_URL} in the ai2b2t plugin configuration.`;
}

/** Validate and normalize the configured hub base URL. */
export function normalizeHubUrl(raw) {
  const value = typeof raw === 'string' ? raw.trim() : '';
  if (!value) {
    throw new Ai2b2tError(
      'invalid_config',
      'hubUrl is empty.',
      `Set hubUrl in the ai2b2t plugin configuration (default ${DEFAULT_HUB_URL}).`,
    );
  }
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    throw new Ai2b2tError(
      'invalid_config',
      'hubUrl is not a valid URL.',
      `Set hubUrl to a full http(s) URL such as ${DEFAULT_HUB_URL}.`,
    );
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Ai2b2tError(
      'invalid_config',
      'hubUrl must use http or https.',
      `Set hubUrl to a full http(s) URL such as ${DEFAULT_HUB_URL}.`,
    );
  }
  return value.replace(/\/+$/, '');
}

function defaultCodeForStatus(status) {
  if (status === 401 || status === 403) return 'unauthorized';
  if (status === 404) return 'not_found';
  if (status === 429) return 'rate_limited';
  if (status >= 500) return 'hub_error';
  return `http_${status}`;
}

function errorFromHub(error, status, settings) {
  const code = typeof error?.code === 'string' && error.code ? error.code : defaultCodeForStatus(status);
  const message = typeof error?.message === 'string' && error.message
    ? error.message
    : `The ai-2b2t hub refused the request (HTTP ${status}).`;
  return new Ai2b2tError(code, message, hintFor(code, settings, status));
}

/**
 * Create a hub client bound to one settings snapshot.
 * @param {{hubUrl: string, agentToken: string, requestTimeoutMs: number}} settings
 */
export function createHubClient(settings) {
  const baseUrl = normalizeHubUrl(settings.hubUrl);
  const token = typeof settings.agentToken === 'string' ? settings.agentToken.trim() : '';
  if (!token) {
    throw new Ai2b2tError(
      'not_configured',
      'The ai2b2t agentToken is empty.',
      'Set agentToken in the ai2b2t plugin configuration. Use hub.agentToken from ai-2b2t/.secrets/hub.json.',
    );
  }

  async function request(method, path, options = {}) {
    const url = `${baseUrl}/api${path}`;
    const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? options.timeoutMs
      : settings.requestTimeoutMs;
    const headers = {
      Authorization: `Bearer ${token}`,
      Accept: 'application/json',
    };
    let body;
    if (options.body !== undefined) {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify(options.body);
    }

    const signals = [];
    if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
      signals.push(AbortSignal.timeout(timeoutMs));
    }
    if (options.signal) signals.push(options.signal);
    const signal = signals.length > 1 ? AbortSignal.any(signals) : signals[0];

    let response;
    try {
      response = await fetch(url, { method, headers, body, signal });
    } catch (error) {
      if (options.signal?.aborted) throw error;
      const name = error?.name ?? '';
      if (name === 'TimeoutError' || name === 'AbortError') {
        throw new Ai2b2tError(
          'hub_timeout',
          `The ai-2b2t hub did not answer within ${Math.round(timeoutMs)} ms.`,
          hintFor('hub_timeout', settings),
        );
      }
      const cause = error?.cause?.code ?? error?.code;
      throw new Ai2b2tError(
        'hub_unreachable',
        `Cannot reach the ai-2b2t hub at ${baseUrl}${cause ? ` (${cause})` : ''}.`,
        unreachableHint(settings),
      );
    }

    let text;
    try {
      text = await response.text();
    } catch (error) {
      if (options.signal?.aborted) throw error;
      throw new Ai2b2tError('hub_unreachable', `The ai-2b2t hub connection broke while reading the response at ${baseUrl}.`, unreachableHint(settings));
    }

    let data = null;
    let parsed = false;
    try {
      data = text ? JSON.parse(text) : null;
      parsed = true;
    } catch {
      parsed = false;
    }

    if (parsed && data && typeof data === 'object' && data.ok === false) {
      throw errorFromHub(data.error, response.status, settings);
    }
    if (!response.ok) {
      throw errorFromHub(parsed && data && typeof data === 'object' ? data.error : undefined, response.status, settings);
    }
    if (!parsed || data === null || typeof data !== 'object') {
      throw new Ai2b2tError(
        'hub_bad_response',
        `The ai-2b2t hub at ${baseUrl} returned a response that is not a JSON object.`,
        `Check that hubUrl points at the ai2b2t hub (default ${DEFAULT_HUB_URL}), not at the website root.`,
      );
    }
    return data;
  }

  return {
    baseUrl,
    request,
    get(path, options) {
      return request('GET', path, options);
    },
    post(path, body, options) {
      return request('POST', path, { ...options, body });
    },
  };
}
