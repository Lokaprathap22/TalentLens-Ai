import { randomBytes } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import {
  PayloadDecryptionError,
  createEmailIdempotencyKey,
  decryptEmailPayload,
  encryptEmailPayload,
  getActiveKeyId,
  initializeIdempotencySecret,
  initializeKeyRing,
  setEncryptionKey,
} from './email-crypto.js';

describe('@talentlens/shared/email-crypto', () => {
  const keyV1 = randomBytes(32).toString('hex');
  const keyV2 = randomBytes(32).toString('hex');
  const keyV3 = randomBytes(32).toString('hex');
  const samplePayload = {
    recipientEmail: 'candidate@example.com',
    subject: 'Consent Invitation',
    html: '<p>Please review</p>',
    text: 'Please review',
  };
  const ctx = { recordId: 'rec-001', idempotencyKey: 'consent_invite:abcdef1234' };

  afterEach(() => {
    initializeIdempotencySecret({ NODE_ENV: 'test' });
    initializeKeyRing({ NODE_ENV: 'test' });
  });

  it('defaults active keyId to v1 and preserves backwards compatibility with v1 records', () => {
    initializeKeyRing({
      NODE_ENV: 'production',
      EMAIL_OUTBOX_ENCRYPTION_KEY: keyV1,
    });

    expect(getActiveKeyId()).toBe('v1');
    const encrypted = encryptEmailPayload(samplePayload, ctx);
    expect(encrypted.keyId).toBe('v1');
    expect(encrypted.encryptedPayload.startsWith('v1:v1:')).toBe(true);

    const decrypted = decryptEmailPayload(encrypted.encryptedPayload, ctx);
    expect(decrypted).toEqual(samplePayload);
  });

  it('supports zero-downtime key rotation (v1 -> v2 -> v3) while decrypting historical records', () => {
    // 1. Encrypt historical record under v1
    initializeKeyRing({
      NODE_ENV: 'production',
      EMAIL_OUTBOX_ACTIVE_KEY_ID: 'v1',
      EMAIL_OUTBOX_ENCRYPTION_KEY: keyV1,
    });
    const historicalV1 = encryptEmailPayload(samplePayload, ctx);
    expect(historicalV1.keyId).toBe('v1');

    // 2. Rotate to v2 keeping v1 in EMAIL_OUTBOX_PREVIOUS_KEYS
    initializeKeyRing({
      NODE_ENV: 'production',
      EMAIL_OUTBOX_ACTIVE_KEY_ID: 'v2',
      EMAIL_OUTBOX_ENCRYPTION_KEY: keyV2,
      EMAIL_OUTBOX_PREVIOUS_KEYS: `v1:${keyV1}`,
    });
    expect(getActiveKeyId()).toBe('v2');

    // Historical v1 record still decrypts cleanly
    expect(decryptEmailPayload(historicalV1.encryptedPayload, ctx)).toEqual(samplePayload);

    // New records encrypt under v2
    const rotatedV2 = encryptEmailPayload(samplePayload, ctx);
    expect(rotatedV2.keyId).toBe('v2');
    expect(rotatedV2.encryptedPayload.startsWith('v1:v2:')).toBe(true);
    expect(decryptEmailPayload(rotatedV2.encryptedPayload, ctx)).toEqual(samplePayload);

    // 3. Rotate to v3 keeping both v1 and v2 in previous keys
    initializeKeyRing({
      NODE_ENV: 'production',
      EMAIL_OUTBOX_ACTIVE_KEY_ID: 'v3',
      EMAIL_OUTBOX_ENCRYPTION_KEY: keyV3,
      EMAIL_OUTBOX_PREVIOUS_KEYS: `v1:${keyV1}, v2:${keyV2}`,
    });
    expect(getActiveKeyId()).toBe('v3');
    expect(decryptEmailPayload(historicalV1.encryptedPayload, ctx)).toEqual(samplePayload);
    expect(decryptEmailPayload(rotatedV2.encryptedPayload, ctx)).toEqual(samplePayload);
  });

  it('fails closed on unknown key IDs during decryption or encryption', () => {
    initializeKeyRing({
      NODE_ENV: 'production',
      EMAIL_OUTBOX_ACTIVE_KEY_ID: 'v2',
      EMAIL_OUTBOX_ENCRYPTION_KEY: keyV2,
    });

    expect(() => encryptEmailPayload(samplePayload, { ...ctx, keyId: 'v99' })).toThrow(
      PayloadDecryptionError,
    );

    const fakeEnvelope = 'v1:v0:AAAAAAAAAAAAAAAA:AAAAAAAAAAAAAAAAAAAAAA==:AAAA';
    expect(() => decryptEmailPayload(fakeEnvelope, ctx)).toThrow(PayloadDecryptionError);
  });

  it('rejects missing active key, invalid key length, invalid hex, malformed keyId, and active/previous collision', () => {
    // Missing active key in production/staging
    expect(() =>
      initializeKeyRing({ NODE_ENV: 'production', EMAIL_OUTBOX_ENCRYPTION_KEY: '' }),
    ).toThrow(/EMAIL_OUTBOX_ENCRYPTION_KEY is required/);

    expect(() =>
      initializeKeyRing({ NODE_ENV: 'staging', EMAIL_OUTBOX_ENCRYPTION_KEY: undefined }),
    ).toThrow(/EMAIL_OUTBOX_ENCRYPTION_KEY is required/);

    // Invalid key length (too short / too long — never silently truncates!)
    expect(() =>
      initializeKeyRing({
        NODE_ENV: 'production',
        EMAIL_OUTBOX_ENCRYPTION_KEY: 'a'.repeat(40),
      }),
    ).toThrow(/must be exactly 32 bytes/);

    expect(() =>
      initializeKeyRing({
        NODE_ENV: 'production',
        EMAIL_OUTBOX_ENCRYPTION_KEY: 'a'.repeat(66),
      }),
    ).toThrow(/must be exactly 32 bytes/);

    // Invalid hex in 64-char key
    expect(() =>
      initializeKeyRing({
        NODE_ENV: 'production',
        EMAIL_OUTBOX_ENCRYPTION_KEY: 'z'.repeat(64),
      }),
    ).toThrow(/valid hexadecimal/);

    // Invalid active keyId (contains colon)
    expect(() =>
      initializeKeyRing({
        NODE_ENV: 'production',
        EMAIL_OUTBOX_ACTIVE_KEY_ID: 'bad:id',
        EMAIL_OUTBOX_ENCRYPTION_KEY: keyV1,
      }),
    ).toThrow(/Invalid EMAIL_OUTBOX_ACTIVE_KEY_ID/);

    // Previous key collides with active keyId
    expect(() =>
      initializeKeyRing({
        NODE_ENV: 'production',
        EMAIL_OUTBOX_ACTIVE_KEY_ID: 'v1',
        EMAIL_OUTBOX_ENCRYPTION_KEY: keyV1,
        EMAIL_OUTBOX_PREVIOUS_KEYS: `v1:${keyV2}`,
      }),
    ).toThrow(/collides with active keyId/);

    // Malformed previous key entry
    expect(() =>
      initializeKeyRing({
        NODE_ENV: 'production',
        EMAIL_OUTBOX_ACTIVE_KEY_ID: 'v2',
        EMAIL_OUTBOX_ENCRYPTION_KEY: keyV2,
        EMAIL_OUTBOX_PREVIOUS_KEYS: 'v1-missing-colon',
      }),
    ).toThrow(/Malformed EMAIL_OUTBOX_PREVIOUS_KEYS/);

    // Previous key with invalid hex
    expect(() =>
      initializeKeyRing({
        NODE_ENV: 'production',
        EMAIL_OUTBOX_ACTIVE_KEY_ID: 'v2',
        EMAIL_OUTBOX_ENCRYPTION_KEY: keyV2,
        EMAIL_OUTBOX_PREVIOUS_KEYS: `v1:${'g'.repeat(64)}`,
      }),
    ).toThrow(/valid hexadecimal/);
  });

  it('enforces AAD binding and supports setEncryptionKey + createEmailIdempotencyKey', () => {
    initializeKeyRing({ NODE_ENV: 'test' });
    setEncryptionKey('custom-v4', keyV3, { setAsActive: true });
    expect(getActiveKeyId()).toBe('custom-v4');

    const idempotencyKey = createEmailIdempotencyKey('invite', 'User@Example.com', 'evt-1');
    const enc = encryptEmailPayload(samplePayload, { recordId: 'r1', idempotencyKey });
    expect(enc.keyId).toBe('custom-v4');

    // Wrong AAD fails authentication
    expect(() =>
      decryptEmailPayload(enc.encryptedPayload, { recordId: 'r2', idempotencyKey }),
    ).toThrow(PayloadDecryptionError);
  });
});
