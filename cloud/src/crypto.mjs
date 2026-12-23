// Secret handling for the ai-2b2t hub.
// - Bearer tokens are compared in constant time (SHA-256 + timingSafeEqual).
// - Account passwords are encrypted at rest with AES-256-GCM.
//   Key = scrypt(stateKey, per-record random salt, N=16384, r=8, p=1) -> 32 bytes.
//   Each record stores kdf params, salt, nonce, tag and ciphertext (base64).
//   AAD binds the ciphertext to the account id so records cannot be swapped.

import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  scryptSync,
  timingSafeEqual,
} from 'node:crypto';

export const SECRET_VERSION = 1;
export const SCRYPT_PARAMS = Object.freeze({ N: 16384, r: 8, p: 1 });
const SCRYPT_MAXMEM = 64 * 1024 * 1024;

export function sha256(value) {
  return createHash('sha256').update(value).digest();
}

/** Constant-time string comparison (compares SHA-256 digests, so lengths do not leak). */
export function safeEqualString(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  if (a.length === 0 || b.length === 0) return false;
  return timingSafeEqual(sha256(a), sha256(b));
}

export function accountAad(id) {
  return `ai2b2t:v1:account:${id}`;
}

function deriveKey(stateKey, salt, params = SCRYPT_PARAMS) {
  return scryptSync(Buffer.from(stateKey, 'utf8'), salt, 32, {
    N: params.N,
    r: params.r,
    p: params.p,
    maxmem: SCRYPT_MAXMEM,
  });
}

/** Encrypt a plaintext password. Returns a self-describing JSON-safe object. */
export function encryptSecret(plaintext, stateKey, aad) {
  if (typeof plaintext !== 'string' || plaintext.length === 0) {
    throw new Error('Refusing to encrypt an empty secret');
  }
  if (typeof stateKey !== 'string' || stateKey.length === 0) {
    throw new Error('State key is required for encryption');
  }
  const salt = randomBytes(16);
  const nonce = randomBytes(12);
  const key = deriveKey(stateKey, salt);
  const cipher = createCipheriv('aes-256-gcm', key, nonce, { authTagLength: 16 });
  if (aad) cipher.setAAD(Buffer.from(aad, 'utf8'));
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    v: SECRET_VERSION,
    alg: 'aes-256-gcm',
    kdf: 'scrypt',
    kdfParams: { ...SCRYPT_PARAMS },
    salt: salt.toString('base64'),
    nonce: nonce.toString('base64'),
    tag: tag.toString('base64'),
    ciphertext: ciphertext.toString('base64'),
  };
}

/** Decrypt a stored password record. Throws a generic error (never includes the secret). */
export function decryptSecret(payload, stateKey, aad) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new Error('Stored secret has an invalid format');
  }
  if (payload.v !== SECRET_VERSION || payload.alg !== 'aes-256-gcm' || payload.kdf !== 'scrypt') {
    throw new Error('Stored secret uses an unsupported format');
  }
  const params = payload.kdfParams;
  if (
    !params ||
    !Number.isInteger(params.N) ||
    !Number.isInteger(params.r) ||
    !Number.isInteger(params.p) ||
    params.N < 2 ||
    params.N > 1 << 20 ||
    params.r < 1 ||
    params.r > 32 ||
    params.p < 1 ||
    params.p > 16
  ) {
    throw new Error('Stored secret has invalid KDF parameters');
  }
  let salt;
  let nonce;
  let tag;
  let ciphertext;
  try {
    salt = Buffer.from(payload.salt, 'base64');
    nonce = Buffer.from(payload.nonce, 'base64');
    tag = Buffer.from(payload.tag, 'base64');
    ciphertext = Buffer.from(payload.ciphertext, 'base64');
  } catch {
    throw new Error('Stored secret has invalid encoding');
  }
  if (salt.length < 8 || nonce.length !== 12 || tag.length !== 16) {
    throw new Error('Stored secret has invalid parameters');
  }
  try {
    const key = deriveKey(stateKey, salt, params);
    const decipher = createDecipheriv('aes-256-gcm', key, nonce, { authTagLength: 16 });
    if (aad) decipher.setAAD(Buffer.from(aad, 'utf8'));
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
  } catch {
    // Wrong state key, tampered record, or mismatched AAD.
    throw new Error('Stored secret could not be decrypted');
  }
}

/** Shape check for a stored encrypted secret (does not decrypt). */
export function isSecretRecord(value) {
  return !!(
    value &&
    typeof value === 'object' &&
    value.v === SECRET_VERSION &&
    value.alg === 'aes-256-gcm' &&
    value.kdf === 'scrypt' &&
    typeof value.ciphertext === 'string' &&
    typeof value.nonce === 'string' &&
    typeof value.tag === 'string' &&
    typeof value.salt === 'string'
  );
}
