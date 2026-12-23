// Tiny fetch-based client for the ai-2b2t hub used by tests.
// Keeps tokens out of URLs and error messages.

export class HubClient {
  constructor({ baseUrl, agentToken, runnerToken }) {
    this.baseUrl = String(baseUrl).replace(/\/+$/, '');
    this.agentToken = agentToken;
    this.runnerToken = runnerToken;
  }

  /**
   * @param {string} method
   * @param {string} path  starts with '/'
   * @param {object} [opts]
   * @param {'agent'|'runner'|'none'} [opts.auth]
   * @param {string} [opts.token] explicit bearer token (overrides auth lookup)
   * @param {any} [opts.body] JSON body
   * @param {string} [opts.rawBody] raw body string (e.g. invalid JSON tests)
   * @param {number} [opts.timeoutMs]
   */
  async request(method, path, { auth = 'agent', token, body, rawBody, headers = {}, timeoutMs = 60000 } = {}) {
    const h = { Accept: 'application/json', ...headers };
    let payload;
    if (rawBody !== undefined) {
      payload = rawBody;
      if (!Object.keys(h).some((k) => k.toLowerCase() === 'content-type')) h['Content-Type'] = 'application/json';
    } else if (body !== undefined) {
      payload = JSON.stringify(body);
      if (!Object.keys(h).some((k) => k.toLowerCase() === 'content-type')) h['Content-Type'] = 'application/json';
    }
    let bearer;
    if (token !== undefined) bearer = token;
    else if (auth === 'agent') bearer = this.agentToken;
    else if (auth === 'runner') bearer = this.runnerToken;
    if (auth !== 'none' && bearer) h.Authorization = `Bearer ${bearer}`;

    const url = `${this.baseUrl}${path}`;
    let res;
    try {
      res = await fetch(url, {
        method,
        headers: h,
        body: payload,
        signal: AbortSignal.timeout(timeoutMs),
        redirect: 'manual',
      });
    } catch (err) {
      const reason = err?.name === 'TimeoutError' ? `timeout after ${timeoutMs}ms` : err?.message || String(err);
      throw new Error(`${method} ${path} failed: ${reason}`);
    }
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      /* non-JSON (e.g. proxy error page) */
    }
    return { status: res.status, headers: res.headers, json, text };
  }
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Poll fn until it returns a truthy value; throws on timeout. */
export async function waitFor(fn, { timeoutMs = 8000, intervalMs = 150, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = await fn();
    if (last) return last;
    await sleep(intervalMs);
  }
  throw new Error(`timed out waiting for ${label}`);
}
