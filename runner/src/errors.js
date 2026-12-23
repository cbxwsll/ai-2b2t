// Error types shared by the runner.

export class RpcError extends Error {
  constructor(code, message, extra) {
    super(message);
    this.name = 'RpcError';
    this.code = code || 'internal_error';
    this.extra = extra && typeof extra === 'object' ? extra : undefined;
  }
}

export class CancelledError extends Error {
  constructor(message = 'cancelled') {
    super(message);
    this.name = 'CancelledError';
    this.code = 'cancelled';
  }
}

export function isCancelled(err) {
  if (!err) return false;
  return err.code === 'cancelled' || err.name === 'AbortError' || err.name === 'CancelledError';
}

/**
 * Build an RpcError with the hint embedded into the message. The hub only
 * forwards {code, message}, so a separate hint field would be lost.
 */
export function fail(code, message, hint) {
  const text = hint ? `${message} Hint: ${hint}` : message;
  return new RpcError(code, text);
}

export function errorToWire(err) {
  if (err instanceof RpcError) {
    return { code: err.code, message: err.message };
  }
  if (isCancelled(err)) {
    return { code: 'cancelled', message: err.message || 'cancelled' };
  }
  // Known MCP client error shape: {code, message} on a plain Error subclass.
  if (err && typeof err.code === 'string' && err.code.startsWith('mcp_')) {
    return { code: err.code, message: err.message || err.code };
  }
  const message = err && err.message ? String(err.message) : String(err);
  return { code: 'internal_error', message: message || 'internal error' };
}
