const crypto = require('crypto');

// AES-256-GCM: 32-byte key (64 hex characters in ENCRYPTION_KEY),
// 12-byte IV (unique per record), 16-byte auth tag.
const ALGORITHM = 'aes-256-gcm';

function getKey() {
  const rawKey = process.env.ENCRYPTION_KEY;
  if (!rawKey) {
    throw new Error('ENCRYPTION_KEY is not set');
  }
  const key = Buffer.from(rawKey.trim(), 'hex');
  if (key.length !== 32) {
    throw new Error(`ENCRYPTION_KEY must be a 64-character hex string (32 bytes). Found length: ${key.length} bytes`);
  }
  return key;
}

function encrypt(text) {
  if (text === null || text === undefined) return text;
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv(ALGORITHM, getKey(), iv);
  const encrypted = Buffer.concat([cipher.update(String(text), 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();
  // Store iv (12 bytes) + authTag (16 bytes) + ciphertext together
  return Buffer.concat([iv, authTag, encrypted]).toString('base64');
}

function decrypt(encryptedBase64) {
  if (!encryptedBase64) return encryptedBase64;
  const data = Buffer.from(encryptedBase64, 'base64');
  if (data.length < 28) {
    throw new Error('Encrypted payload is malformed (too short for IV + auth tag)');
  }
  const iv = data.subarray(0, 12);
  const authTag = data.subarray(12, 28);
  const encrypted = data.subarray(28);

  const decipher = crypto.createDecipheriv(ALGORITHM, getKey(), iv);
  decipher.setAuthTag(authTag);
  return Buffer.concat([decipher.update(encrypted), decipher.final()]).toString('utf8');
}

module.exports = { encrypt, decrypt };
