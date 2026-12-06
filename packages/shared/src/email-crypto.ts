import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes } from 'node:crypto';

export class PayloadDecryptionError extends Error {
  public readonly code: string;

  constructor(message = 'Decryption or authentication tag verification failed') {
    super(message);
    this.name = 'PayloadDecryptionError';
    this.code = 'PAYLOAD_DECRYPTION_FAILED';
  }
}

export interface SensitiveEmailPayload {
  recipientEmail: string;
  subject: string;
  html: string;
  text: string;
  metadata?: Record<string, unknown> | undefined;
}

export interface EncryptionContext {
  recordId: string;
  idempotencyKey: string;
  keyId?: string | undefined;
}

const DEFAULT_ACTIVE_KEY_ID = 'v1';
const KEY_ID_REGEX = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const HEX_64_REGEX = /^[0-9a-f]{64}$/i;

const DEFAULT_DEV_KEY = createHash('sha256')
  .update('talentlens-default-dev-outbox-key-do-not-use-in-prod-v1')
  .digest();

const DEV_TEST_IDEMPOTENCY_SECRET = createHash('sha256')
  .update('talentlens-dedicated-dev-test-idempotency-secret-do-not-use-in-prod-v1')
  .digest();

const KEY_RING = new Map<string, Buffer>();
let ACTIVE_KEY_ID = DEFAULT_ACTIVE_KEY_ID;
let KEY_RING_INITIALIZED = false;

let IDEMPOTENCY_SECRET: Buffer = DEV_TEST_IDEMPOTENCY_SECRET;
let IDEMPOTENCY_INITIALIZED = false;

export const VALID_NODE_ENVS = ['development', 'test', 'staging', 'production'] as const;
export type ValidNodeEnv = (typeof VALID_NODE_ENVS)[number];

export function resolveValidNodeEnv(env: NodeJS.ProcessEnv = process.env): ValidNodeEnv {
  const rawNodeEnv = env['NODE_ENV']?.trim();
  if (!rawNodeEnv) {
    throw new Error(
      'NODE_ENV is required and must be explicitly set to "development", "test", "staging", or "production". Failing closed.',
    );
  }
  if (!VALID_NODE_ENVS.includes(rawNodeEnv as ValidNodeEnv)) {
    throw new Error(
      `Invalid NODE_ENV "${rawNodeEnv}". Must be explicitly set to "development", "test", "staging", or "production". Failing closed.`,
    );
  }
  return rawNodeEnv as ValidNodeEnv;
}

export function validateKeyId(keyId: string, label = 'keyId'): string {
  const trimmed = keyId.trim();
  if (!KEY_ID_REGEX.test(trimmed)) {
    throw new Error(
      `Invalid ${label}. Must match /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/ without colons or whitespace. Failing closed.`,
    );
  }
  return trimmed;
}

function parseExact32ByteKey(rawInput: string | Buffer, label: string): Buffer {
  if (Buffer.isBuffer(rawInput)) {
    if (rawInput.length !== 32) {
      throw new Error(
        `${label} must be exactly 32 bytes (64 hex characters or 32 raw bytes). Failing closed.`,
      );
    }
    return Buffer.from(rawInput);
  }

  const trimmed = rawInput.trim();
  if (trimmed.length === 64) {
    if (!HEX_64_REGEX.test(trimmed)) {
      throw new Error(
        `${label} must contain valid hexadecimal characters when 64 characters long. Failing closed.`,
      );
    }
    const decoded = Buffer.from(trimmed, 'hex');
    if (decoded.length !== 32) {
      throw new Error(
        `${label} must be exactly 32 bytes (64 hex characters or 32 raw bytes). Failing closed.`,
      );
    }
    return decoded;
  }

  const utf8Buf = Buffer.from(trimmed, 'utf8');
  if (utf8Buf.length === 32) {
    return utf8Buf;
  }

  throw new Error(
    `${label} must be exactly 32 bytes (64 hex characters or 32 raw bytes). Failing closed.`,
  );
}

/**
 * Initializes and validates the dedicated HMAC secret for outbox idempotency key generation.
 * In production and staging, EMAIL_OUTBOX_IDEMPOTENCY_SECRET is mandatory and must
 * be at least 32 bytes (64 hex characters or 32+ raw bytes). Fails closed immediately
 * if missing or insufficient.
 */
export function initializeIdempotencySecret(env: NodeJS.ProcessEnv = process.env): void {
  const nodeEnv = resolveValidNodeEnv(env);
  const isProductionOrStaging = nodeEnv === 'production' || nodeEnv === 'staging';
  const rawSecret = env['EMAIL_OUTBOX_IDEMPOTENCY_SECRET'];

  if (rawSecret && rawSecret.trim().length > 0) {
    const trimmed = rawSecret.trim();
    let secretBuf: Buffer | null = null;

    if (trimmed.length === 64 && HEX_64_REGEX.test(trimmed)) {
      secretBuf = Buffer.from(trimmed, 'hex');
    } else if (trimmed.length === 64 && isProductionOrStaging) {
      const utf8Buf = Buffer.from(trimmed, 'utf8');
      secretBuf = utf8Buf.length >= 32 ? utf8Buf : null;
    } else {
      secretBuf = Buffer.from(trimmed, 'utf8');
    }

    if (secretBuf && secretBuf.length >= 32) {
      IDEMPOTENCY_SECRET = secretBuf;
      IDEMPOTENCY_INITIALIZED = true;
      return;
    }

    if (isProductionOrStaging) {
      throw new Error(
        'EMAIL_OUTBOX_IDEMPOTENCY_SECRET must be at least 32 bytes (64 hex characters or 32 raw bytes). Failing closed.',
      );
    }
  }

  if (isProductionOrStaging) {
    throw new Error(
      'EMAIL_OUTBOX_IDEMPOTENCY_SECRET is required in production and staging environments. Failing closed.',
    );
  }

  IDEMPOTENCY_SECRET = DEV_TEST_IDEMPOTENCY_SECRET;
  IDEMPOTENCY_INITIALIZED = true;
}

/**
 * Returns the active HMAC secret used for idempotency keys.
 */
export function getIdempotencyHmacKey(): Buffer {
  if (!IDEMPOTENCY_INITIALIZED) {
    initializeIdempotencySecret();
  }
  return IDEMPOTENCY_SECRET;
}

/**
 * Explicitly sets the HMAC secret for test suites.
 */
export function setIdempotencySecret(secret: Buffer | string): void {
  const secretBuf =
    typeof secret === 'string'
      ? secret.length === 64 && HEX_64_REGEX.test(secret)
        ? Buffer.from(secret, 'hex')
        : Buffer.from(secret, 'utf8')
      : secret;

  if (secretBuf.length < 32) {
    throw new Error('Idempotency HMAC secret must be at least 32 bytes (256 bits).');
  }
  IDEMPOTENCY_SECRET = secretBuf;
  IDEMPOTENCY_INITIALIZED = true;
}

/**
 * Computes a privacy-preserving deterministic idempotency key for outbox records.
 */
export function createEmailIdempotencyKey(
  prefix: string,
  recipientEmail: string,
  eventIdentity: string,
  hmacKey?: Buffer,
): string {
  const normalizedEmail = recipientEmail.trim().toLowerCase();
  const key = hmacKey ?? getIdempotencyHmacKey();
  const digest = createHmac('sha256', key)
    .update(`${normalizedEmail}:${eventIdentity}`)
    .digest('hex')
    .slice(0, 32);
  return `${prefix}:${digest}`;
}

/**
 * Initializes the AES-256-GCM keyring from environment variables:
 * - EMAIL_OUTBOX_ACTIVE_KEY_ID: optional active key identifier (defaults to "v1")
 * - EMAIL_OUTBOX_ENCRYPTION_KEY: active 32-byte AES-256 key (64 hex chars or 32 raw bytes)
 * - EMAIL_OUTBOX_PREVIOUS_KEYS: optional comma-separated "<keyId>:<key>" pairs for decrypting historical rows
 *
 * Strictly validates all key IDs and key material, rejects key-ID collisions with the active key,
 * and fails closed in production/staging if required keys are missing or malformed.
 */
export function initializeKeyRing(env: NodeJS.ProcessEnv = process.env): void {
  const nodeEnv = resolveValidNodeEnv(env);
  const isProductionOrStaging = nodeEnv === 'production' || nodeEnv === 'staging';

  const rawActiveKeyId = env['EMAIL_OUTBOX_ACTIVE_KEY_ID'];
  const resolvedActiveKeyId =
    rawActiveKeyId && rawActiveKeyId.trim().length > 0
      ? validateKeyId(rawActiveKeyId, 'EMAIL_OUTBOX_ACTIVE_KEY_ID')
      : DEFAULT_ACTIVE_KEY_ID;

  const envKey = env['EMAIL_OUTBOX_ENCRYPTION_KEY'];
  const previousKeys = env['EMAIL_OUTBOX_PREVIOUS_KEYS'];

  const nextRing = new Map<string, Buffer>();

  if (envKey && envKey.trim().length > 0) {
    const activeBuf = parseExact32ByteKey(envKey, 'EMAIL_OUTBOX_ENCRYPTION_KEY');
    nextRing.set(resolvedActiveKeyId, activeBuf);
  } else if (isProductionOrStaging) {
    throw new Error(
      'EMAIL_OUTBOX_ENCRYPTION_KEY is required in production and staging environments. Failing closed.',
    );
  } else {
    nextRing.set(resolvedActiveKeyId, DEFAULT_DEV_KEY);
  }

  if (previousKeys && previousKeys.trim().length > 0) {
    const entries = previousKeys.split(',');
    for (const rawEntry of entries) {
      const entry = rawEntry.trim();
      if (entry.length === 0) {
        continue;
      }
      const colonIdx = entry.indexOf(':');
      if (colonIdx <= 0) {
        throw new Error(
          'Malformed EMAIL_OUTBOX_PREVIOUS_KEYS entry. Expected "<keyId>:<64-hex-key>" pairs. Failing closed.',
        );
      }
      const keyId = validateKeyId(entry.slice(0, colonIdx), 'EMAIL_OUTBOX_PREVIOUS_KEYS keyId');
      const keyVal = entry.slice(colonIdx + 1).trim();

      if (keyId === resolvedActiveKeyId) {
        throw new Error(
          `EMAIL_OUTBOX_PREVIOUS_KEYS keyId "${keyId}" collides with active keyId "${resolvedActiveKeyId}". Failing closed.`,
        );
      }
      if (nextRing.has(keyId)) {
        throw new Error(
          `Duplicate keyId "${keyId}" in EMAIL_OUTBOX_PREVIOUS_KEYS. Failing closed.`,
        );
      }

      const buf = parseExact32ByteKey(keyVal, `EMAIL_OUTBOX_PREVIOUS_KEYS[${keyId}]`);
      nextRing.set(keyId, buf);
    }
  }

  KEY_RING.clear();
  for (const [k, v] of nextRing.entries()) {
    KEY_RING.set(k, v);
  }
  ACTIVE_KEY_ID = resolvedActiveKeyId;
  KEY_RING_INITIALIZED = true;
}

// Initialization is intentionally deferred to explicit startup calls (server.ts / readiness.ts)
// or first cryptographic use so ESM import hoisting never executes before dotenv.config().

export function setEncryptionKey(
  keyId: string,
  key: Buffer | string,
  options?: { setAsActive?: boolean | undefined },
): void {
  const validId = validateKeyId(keyId);
  const keyBuf = parseExact32ByteKey(key, `Encryption key "${validId}"`);
  KEY_RING.set(validId, keyBuf);
  if (options?.setAsActive) {
    ACTIVE_KEY_ID = validId;
  }
  KEY_RING_INITIALIZED = true;
}

export function setActiveKeyId(keyId: string): void {
  const validId = validateKeyId(keyId, 'active keyId');
  if (!KEY_RING.has(validId)) {
    throw new Error(`Cannot set active keyId to "${validId}": key is not loaded in keyring.`);
  }
  ACTIVE_KEY_ID = validId;
}

export function getActiveKeyId(): string {
  if (!KEY_RING_INITIALIZED) {
    initializeKeyRing();
  }
  return ACTIVE_KEY_ID;
}

function computeAad(context: { recordId: string; idempotencyKey: string }): Buffer {
  return Buffer.from(`${context.recordId}:${context.idempotencyKey}`, 'utf8');
}

/**
 * Encrypts sensitive email payload at rest using AES-256-GCM with unique IV and AAD binding.
 */
export function encryptEmailPayload(
  payload: SensitiveEmailPayload,
  context: EncryptionContext,
): { encryptedPayload: string; keyId: string } {
  if (!KEY_RING_INITIALIZED) {
    initializeKeyRing();
  }
  const keyId = context.keyId ? validateKeyId(context.keyId) : getActiveKeyId();
  const key = KEY_RING.get(keyId);
  if (!key) {
    throw new PayloadDecryptionError(`Unknown encryption keyId: "${keyId}"`);
  }

  const iv = randomBytes(12); // Standard 96-bit nonce for GCM
  const cipher = createCipheriv('aes-256-gcm', key, iv);

  const aad = computeAad(context);
  cipher.setAAD(aad);

  const serialized = JSON.stringify(payload);
  const ciphertext = Buffer.concat([cipher.update(serialized, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();

  // Serialization format: v1:<keyId>:<iv_b64>:<tag_b64>:<ciphertext_b64>
  const envelope = `v1:${keyId}:${iv.toString('base64')}:${tag.toString('base64')}:${ciphertext.toString('base64')}`;

  return {
    encryptedPayload: envelope,
    keyId,
  };
}

/**
 * Decrypts authenticated email payload, verifying auth tag and AAD binding.
 * Throws PayloadDecryptionError on tamper, key mismatch, or corruption without leaking data.
 */
export function decryptEmailPayload(
  envelope: string,
  context: { recordId: string; idempotencyKey: string },
): SensitiveEmailPayload {
  if (!KEY_RING_INITIALIZED) {
    initializeKeyRing();
  }
  if (!envelope || !envelope.startsWith('v1:')) {
    throw new PayloadDecryptionError('Invalid or unsupported envelope format.');
  }

  const parts = envelope.split(':');
  if (parts.length !== 5) {
    throw new PayloadDecryptionError('Malformed encrypted payload format.');
  }

  const [, keyId, ivB64, tagB64, ciphertextB64] = parts;

  if (!keyId || !ivB64 || !tagB64 || !ciphertextB64) {
    throw new PayloadDecryptionError('Missing fields in encrypted envelope.');
  }

  const key = KEY_RING.get(keyId);
  if (!key) {
    throw new PayloadDecryptionError(`Missing encryption key for keyId: "${keyId}"`);
  }

  try {
    const iv = Buffer.from(ivB64, 'base64');
    const tag = Buffer.from(tagB64, 'base64');
    const ciphertext = Buffer.from(ciphertextB64, 'base64');

    if (iv.length !== 12 || tag.length !== 16) {
      throw new PayloadDecryptionError('Invalid IV or authentication tag length.');
    }

    const decipher = createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(tag);

    const aad = computeAad(context);
    decipher.setAAD(aad);

    const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    const parsed = JSON.parse(decrypted.toString('utf8')) as SensitiveEmailPayload;

    return parsed;
  } catch (err: unknown) {
    if (err instanceof PayloadDecryptionError) {
      throw err;
    }
    // Conceal cryptographic exception details to avoid oracle leaks
    throw new PayloadDecryptionError();
  }
}
