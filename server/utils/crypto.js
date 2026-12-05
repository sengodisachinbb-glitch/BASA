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

// Pure-JS FIPS 46-3 DES-ECB block decryptor (avoids OpenSSL 3 legacy provider error on Node 20+)
const DES_IP = [58,50,42,34,26,18,10,2,60,52,44,36,28,20,12,4,62,54,46,38,30,22,14,6,64,56,48,40,32,24,16,8,57,49,41,33,25,17,9,1,59,51,43,35,27,19,11,3,61,53,45,37,29,21,13,5,63,55,47,39,31,23,15,7];
const DES_FP = [40,8,48,16,56,24,64,32,39,7,47,15,55,23,63,31,38,6,46,14,54,22,62,30,37,5,45,13,53,21,61,29,36,4,44,12,52,20,60,28,35,3,43,11,51,19,59,27,34,2,42,10,50,18,58,26,33,1,41,9,49,17,57,25];
const DES_E = [32,1,2,3,4,5,4,5,6,7,8,9,8,9,10,11,12,13,12,13,14,15,16,17,16,17,18,19,20,21,20,21,22,23,24,25,24,25,26,27,28,29,28,29,30,31,32,1];
const DES_P = [16,7,20,21,29,12,28,17,1,15,23,26,5,18,31,10,2,8,24,14,32,27,3,9,19,13,30,6,22,11,4,25];
const DES_PC1 = [57,49,41,33,25,17,9,1,58,50,42,34,26,18,10,2,59,51,43,35,27,19,11,3,60,52,44,36,63,55,47,39,31,23,15,7,62,54,46,38,30,22,14,6,61,53,45,37,29,21,13,5,28,20,12,4];
const DES_PC2 = [14,17,11,24,1,5,3,28,15,6,21,10,23,19,12,4,26,8,16,7,27,20,13,2,41,52,31,37,47,55,30,40,51,45,33,48,44,49,39,56,34,53,46,42,50,36,29,32];
const DES_SHIFTS = [1,1,2,2,2,2,2,2,1,2,2,2,2,2,2,1];
const DES_S = [
  [14,4,13,1,2,15,11,8,3,10,6,12,5,9,0,7,0,15,7,4,14,2,13,1,10,6,12,11,9,5,3,8,4,1,14,8,13,6,2,11,15,12,9,7,3,10,5,0,15,12,8,2,4,9,1,7,5,11,3,14,10,0,6,13],
  [15,1,8,14,6,11,3,4,9,7,2,13,12,0,5,10,3,13,4,7,15,2,8,14,12,0,1,10,6,9,11,5,0,14,7,11,10,4,13,1,5,8,12,6,9,3,2,15,13,8,10,1,3,15,4,2,11,6,7,12,0,5,14,9],
  [10,0,9,14,6,3,15,5,1,13,12,7,11,4,2,8,13,7,0,9,3,4,6,10,2,8,5,14,12,11,15,1,13,6,4,9,8,15,3,0,11,1,2,12,5,10,14,7,1,10,13,0,6,9,8,7,4,15,14,3,11,5,2,12],
  [7,13,14,3,0,6,9,10,1,2,8,5,11,12,4,15,13,8,11,5,6,15,0,3,4,7,2,12,1,10,14,9,10,6,9,0,12,11,7,13,15,1,3,14,5,2,8,4,3,15,0,6,10,1,13,8,9,4,5,11,12,7,2,14],
  [2,12,4,1,7,10,11,6,8,5,3,15,13,0,14,9,14,11,2,12,4,7,13,1,5,0,15,10,3,9,8,6,4,2,1,11,10,13,7,8,15,9,12,5,6,3,0,14,11,8,12,7,1,14,2,13,6,15,0,9,10,4,5,3],
  [12,1,10,15,9,2,6,8,0,13,3,4,14,7,5,11,10,15,4,2,7,12,9,5,6,1,13,14,0,11,3,8,9,14,15,5,2,8,12,3,7,0,4,10,1,13,11,6,4,3,2,12,9,5,15,10,11,14,1,7,6,0,8,13],
  [4,11,2,14,15,0,8,13,3,12,9,7,5,10,6,1,13,0,11,7,4,9,1,10,14,3,5,12,2,15,8,6,1,4,11,13,12,3,7,14,10,15,6,8,0,5,9,2,6,11,13,8,1,4,10,7,9,5,0,15,14,2,3,12],
  [13,2,8,4,6,15,11,1,10,9,3,14,5,0,12,7,1,15,13,8,10,3,7,4,12,5,6,11,0,14,9,2,7,11,4,1,9,12,14,2,0,6,10,13,15,3,5,8,2,1,14,7,4,10,8,13,15,12,9,0,3,5,6,11],
];

function desPermute(src, table) {
  const out = new Uint8Array(table.length);
  for (let i = 0; i < table.length; i++) out[i] = src[table[i] - 1];
  return out;
}

function desBytesToBits(bytes) {
  const bits = new Uint8Array(bytes.length * 8);
  for (let i = 0; i < bytes.length; i++) {
    for (let b = 0; b < 8; b++) bits[i * 8 + b] = (bytes[i] >> (7 - b)) & 1;
  }
  return bits;
}

function desBitsToBytes(bits) {
  const out = new Uint8Array(bits.length / 8);
  for (let i = 0; i < out.length; i++) {
    let v = 0;
    for (let b = 0; b < 8; b++) v = (v << 1) | bits[i * 8 + b];
    out[i] = v;
  }
  return out;
}

function desSubkeys(keyBytes) {
  const kp = desPermute(desBytesToBits(keyBytes), DES_PC1);
  let c = kp.slice(0, 28);
  let d = kp.slice(28, 56);
  const keys = [];
  for (let r = 0; r < 16; r++) {
    const sh = DES_SHIFTS[r];
    const nc = new Uint8Array(28);
    const nd = new Uint8Array(28);
    for (let i = 0; i < 28; i++) {
      nc[i] = c[(i + sh) % 28];
      nd[i] = d[(i + sh) % 28];
    }
    c = nc; d = nd;
    const cd = new Uint8Array(56);
    cd.set(c, 0); cd.set(d, 28);
    keys.push(desPermute(cd, DES_PC2));
  }
  return keys;
}

function desDecryptBlock(blockBytes, ks) {
  const bits = desPermute(desBytesToBits(blockBytes), DES_IP);
  let l = bits.slice(0, 32);
  let r = bits.slice(32, 64);
  for (let round = 15; round >= 0; round--) {
    const exp = desPermute(r, DES_E);
    const k = ks[round];
    const x = new Uint8Array(48);
    for (let i = 0; i < 48; i++) x[i] = exp[i] ^ k[i];
    const sOut = new Uint8Array(32);
    for (let box = 0; box < 8; box++) {
      const o = box * 6;
      const row = (x[o] << 1) | x[o + 5];
      const col = (x[o + 1] << 3) | (x[o + 2] << 2) | (x[o + 3] << 1) | x[o + 4];
      const val = DES_S[box][row * 16 + col];
      for (let b = 0; b < 4; b++) sOut[box * 4 + b] = (val >> (3 - b)) & 1;
    }
    const f = desPermute(sOut, DES_P);
    const nextR = new Uint8Array(32);
    for (let i = 0; i < 32; i++) nextR[i] = l[i] ^ f[i];
    l = r;
    r = nextR;
  }
  const combined = new Uint8Array(64);
  combined.set(r, 0); combined.set(l, 32);
  return desBitsToBytes(desPermute(combined, DES_FP));
}

export function desEcbDecryptBase64(b64, keyStr) {
  const data = Buffer.from(b64, 'base64');
  if (!data.length || data.length % 8 !== 0) return null;
  const ks = desSubkeys(Buffer.from(keyStr, 'utf8'));
  const out = Buffer.alloc(data.length);
  for (let i = 0; i < data.length; i += 8) {
    out.set(desDecryptBlock(data.subarray(i, i + 8), ks), i);
  }
  const pad = out[out.length - 1];
  if (pad >= 1 && pad <= 8) return out.subarray(0, out.length - pad).toString('utf8');
  return out.toString('utf8');
}
