// Error types and wire error helpers for the ai-2b2t hub.
// Every client-visible error is { ok:false, error:{ code, message } }; no stacks.

export class HttpError extends Error {
  constructor(status, code, message) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
    this.code = code;
  }
}

export const errors = {
  badRequest(message, code = 'validation_error') {
    return new HttpError(400, code, message);
  },
  unauthorized(message = 'Missing or invalid bearer token') {
    return new HttpError(401, 'unauthorized', message);
  },
  notFound(code = 'not_found', message = 'Not found') {
    return new HttpError(404, code, message);
  },
  methodNotAllowed(message = 'Method not allowed') {
    return new HttpError(405, 'method_not_allowed', message);
  },
  payloadTooLarge(message = 'Request body is too large') {
    return new HttpError(413, 'payload_too_large', message);
  },
  unsupportedMediaType(message = 'Unsupported content type') {
    return new HttpError(415, 'unsupported_media_type', message);
  },
  internal(message = 'Internal server error') {
    return new HttpError(500, 'internal_error', message);
  },
};

export function errorBody(code, message) {
  return { ok: false, error: { code, message } };
}

const CODE_RE = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/;

/**
 * Reduce any runner-supplied error into the safe wire shape { code, message }.
 * Never forwards stacks, extra fields, or non-JSON values.
 */
export function normalizeErrorPayload(raw, fallbackCode = 'runner_error', fallbackMessage = 'Runner reported an error') {
  let code = fallbackCode;
  let message = fallbackMessage;
  if (typeof raw === 'string' && raw.trim()) {
    message = raw.trim();
  } else if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    if (typeof raw.code === 'string' && CODE_RE.test(raw.code)) code = raw.code;
    if (typeof raw.message === 'string' && raw.message.trim()) message = raw.message.trim();
  }
  if (message.length > 2000) message = `${message.slice(0, 2000)}…`;
  return { code, message };
}
