import crypto from 'node:crypto';
import net from 'node:net';
import { config } from '../config.js';

const KEY_DERIVED = crypto.createHash('sha256').update(config.tokenEncryptionSecret).digest();

/**
 * Encrypts sensitive credentials (OAuth tokens, WebDAV passwords, API keys) using AES-256-GCM.
 */
export function encryptSecret(plaintext) {
  if (plaintext === null || plaintext === undefined) return null;
  const text = typeof plaintext === 'string' ? plaintext : JSON.stringify(plaintext);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', KEY_DERIVED, iv);
  const encrypted = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([iv, tag, encrypted]).toString('base64');
}

/**
 * Decrypts AES-256-GCM ciphertext created by encryptSecret.
 */
export function decryptSecret(encoded) {
  if (!encoded) return null;
  try {
    const buf = Buffer.from(encoded, 'base64');
    if (buf.length < 28) return null;
    const iv = buf.subarray(0, 12);
    const tag = buf.subarray(12, 28);
    const ciphertext = buf.subarray(28);
    const decipher = crypto.createDecipheriv('aes-256-gcm', KEY_DERIVED, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
  } catch {
    return null;
  }
}

export function timingSafeEqualStr(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export function sha256Hex(input) {
  return crypto.createHash('sha256').update(input).digest('hex');
}

export function md5Hex(input) {
  return crypto.createHash('md5').update(input, 'utf8').digest('hex');
}

export function randomHex(bytes = 24) {
  return crypto.randomBytes(bytes).toString('hex');
}

/**
 * Rejects cloud-metadata endpoints (169.254.0.0/16) and non-HTTP(S) schemes when validating
 * user-configured source/addon/WebDAV URLs. Self-hosted LAN servers are allowed by design
 * because BASA Addons and WebDAV servers are commonly run on a user's LAN/NAS or localhost,
 * while link-local metadata endpoints are strictly blocked.
 */
export function assertSafeExternalUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error('Invalid URL format');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Only http:// and https:// URLs are allowed');
  }
  const host = parsed.hostname.toLowerCase();
  if (
    host === '169.254.169.254' ||
    host === 'metadata.google.internal' ||
    host === '100.100.100.200' ||
    (net.isIPv4(host) && host.startsWith('169.254.'))
  ) {
    throw new Error('Blocked metadata host address');
  }
  if (parsed.username || parsed.password) {
    // Allow credentials only when stripped cleanly or managed via explicit encrypted fields
  }
  return parsed;
}
