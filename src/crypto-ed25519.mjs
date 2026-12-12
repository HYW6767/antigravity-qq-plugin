import crypto from 'node:crypto';

// ASN.1 DER PKCS#8 header for a 32-byte Ed25519 private key seed:
// SEQUENCE (46) { INTEGER 0, SEQUENCE { OID 1.3.101.112 }, OCTET STRING (34) { OCTET STRING (32) <seed> } }
const ED25519_PKCS8_PREFIX = Buffer.from(
  '302e020100300506032b657004220420',
  'hex'
);

/**
 * Derive a 32-byte Ed25519 seed from QQ Bot clientSecret according to the
 * official QQ Bot Webhook specification (repeat until >= 32 bytes, then slice).
 * @param {string} botSecret
 * @returns {Buffer}
 */
export function deriveEd25519Seed(botSecret) {
  if (!botSecret || typeof botSecret !== 'string') {
    throw new Error('botSecret must be a non-empty string');
  }
  let seed = botSecret;
  while (Buffer.byteLength(seed, 'utf8') < 32) {
    seed += seed;
  }
  return Buffer.from(seed, 'utf8').subarray(0, 32);
}

/**
 * Derive Ed25519 KeyObject pair from QQ Bot clientSecret.
 * @param {string} botSecret
 * @returns {{ privateKey: crypto.KeyObject, publicKey: crypto.KeyObject }}
 */
export function deriveEd25519KeyPair(botSecret) {
  const seed = deriveEd25519Seed(botSecret);
  const pkcs8Der = Buffer.concat([ED25519_PKCS8_PREFIX, seed]);
  const privateKey = crypto.createPrivateKey({
    key: pkcs8Der,
    format: 'der',
    type: 'pkcs8',
  });
  const publicKey = crypto.createPublicKey(privateKey);
  return { privateKey, publicKey };
}

/**
 * Sign a QQ Webhook URL validation challenge (op: 13).
 * Message format: event_ts + plain_token (exact order required by QQ Bot API).
 * @param {string} eventTs
 * @param {string} plainToken
 * @param {string} botSecret
 * @returns {string} Hex-encoded 64-byte Ed25519 signature
 */
export function signWebhookValidation(eventTs, plainToken, botSecret) {
  const { privateKey } = deriveEd25519KeyPair(botSecret);
  const msg = Buffer.from(`${eventTs}${plainToken}`, 'utf8');
  const sig = crypto.sign(null, msg, privateKey);
  return sig.toString('hex');
}

/**
 * Verify a QQ Webhook event push signature (X-Signature-Ed25519 & X-Signature-Timestamp).
 * Message format: timestamp + rawBody.
 * @param {string} timestamp
 * @param {Buffer|string} rawBody
 * @param {string} signatureHex
 * @param {string} botSecret
 * @returns {boolean}
 */
export function verifyWebhookSignature(timestamp, rawBody, signatureHex, botSecret) {
  if (!timestamp || !signatureHex || !botSecret) {
    return false;
  }
  if (!/^[0-9a-fA-F]{128}$/.test(signatureHex)) {
    return false;
  }
  try {
    const { publicKey } = deriveEd25519KeyPair(botSecret);
    const bodyBuf = Buffer.isBuffer(rawBody)
      ? rawBody
      : Buffer.from(String(rawBody ?? ''), 'utf8');
    const tsBuf = Buffer.from(String(timestamp), 'utf8');
    const msg = Buffer.concat([tsBuf, bodyBuf]);
    const sigBuf = Buffer.from(signatureHex, 'hex');
    return crypto.verify(null, msg, publicKey, sigBuf);
  } catch {
    return false;
  }
}
