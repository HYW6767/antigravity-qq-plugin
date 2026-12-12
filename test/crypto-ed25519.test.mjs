import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import test from 'node:test';
import {
  deriveEd25519KeyPair,
  deriveEd25519Seed,
  signWebhookValidation,
  verifyWebhookSignature,
} from '../src/crypto-ed25519.mjs';

test('deriveEd25519Seed expands short secrets by repeating to 32 bytes', () => {
  const seed = deriveEd25519Seed('abc123');
  assert.equal(seed.length, 32);
  assert.equal(seed.toString('utf8'), 'abc123abc123abc123abc123abc123ab');
});

test('deriveEd25519Seed truncates secrets longer than 32 bytes', () => {
  const longSecret = '0123456789abcdef0123456789abcdefEXTRA';
  const seed = deriveEd25519Seed(longSecret);
  assert.equal(seed.length, 32);
  assert.equal(seed.toString('utf8'), '0123456789abcdef0123456789abcdef');
});

test('signWebhookValidation produces verifiable Ed25519 signature over event_ts + plain_token', () => {
  const secret = 'my_qq_bot_secret';
  const eventTs = '1725442341';
  const plainToken = 'ArqOzRMeU5tMy5fx';

  const sigHex = signWebhookValidation(eventTs, plainToken, secret);
  assert.match(sigHex, /^[0-9a-f]{128}$/);

  const { publicKey } = deriveEd25519KeyPair(secret);
  const ok = crypto.verify(
    null,
    Buffer.from(`${eventTs}${plainToken}`, 'utf8'),
    publicKey,
    Buffer.from(sigHex, 'hex')
  );
  assert.equal(ok, true);
});

test('verifyWebhookSignature accepts valid signature and rejects tampered payloads', () => {
  const secret = 'test_secret_12345';
  const { privateKey } = deriveEd25519KeyPair(secret);
  const timestamp = '1725442500';
  const rawBody = JSON.stringify({ op: 0, t: 'C2C_MESSAGE_CREATE', d: { content: 'hi' } });

  const sigHex = crypto
    .sign(null, Buffer.from(`${timestamp}${rawBody}`, 'utf8'), privateKey)
    .toString('hex');

  assert.equal(verifyWebhookSignature(timestamp, rawBody, sigHex, secret), true);
  assert.equal(verifyWebhookSignature(timestamp, `${rawBody} `, sigHex, secret), false);
  assert.equal(verifyWebhookSignature('1725442501', rawBody, sigHex, secret), false);
  assert.equal(verifyWebhookSignature(timestamp, rawBody, sigHex, 'wrong_secret'), false);
  assert.equal(verifyWebhookSignature(timestamp, rawBody, 'not-hex', secret), false);
});
