// The key handling behind a partner's database login (plan PR #10, section 3, "The passkey flow"). One file, used by
// the browser (the enrolment page), by the operator's scripts and by the tests: it uses only the Web Crypto API, which
// browsers and Node 22 share. Nothing here talks to a server or a database.
//
//   K        32 random bytes made in the partner's browser. The Postgres password is its lowercase hex.
//   wrapped  K under AES-GCM, keyed by HKDF of the passkey's PRF value. Kept by the server; useless without the passkey.
//   sealed   K to the operator's P-256 public key (ephemeral ECDH, HKDF, AES-GCM), bound to the user id. Kept by the
//            server until the operator approves; useless without the operator's private key.
//   fingerprint  16 hex characters of SHA-256 over a tag, the user id, the WORKSPACE id and K. Shown to the partner,
//            told to the operator out of band, never stored. Because it covers the person and the workspace, the
//            operator's script matches it only if it resolved the same person and the same workspace the partner's
//            page was on: an email or a workspace address re-pointed in the database gives a different fingerprint.
const enc = new TextEncoder();
type Bytes = Uint8Array<ArrayBuffer>;

export const toHex = (b: Uint8Array) => [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
export function toB64(b: Uint8Array): string {
  let s = '';
  for (const x of b) s += String.fromCharCode(x);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
export function fromB64(s: string): Bytes {
  const bin = atob(s.replace(/-/g, '+').replace(/_/g, '/'));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
const concat = (...parts: Uint8Array[]): Bytes => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
};
const sha256 = async (b: Bytes): Promise<Bytes> => new Uint8Array(await crypto.subtle.digest('SHA-256', b));

export const KEY_BYTES = 32;
export const newKey = (): Bytes => crypto.getRandomValues(new Uint8Array(KEY_BYTES));
/** The Postgres password for K: 64 lowercase hex characters (256 bits; Neon asks for 60). */
export const passwordOf = (k: Uint8Array) => toHex(k);
export const isPassword = (s: string) => /^[0-9a-f]{64}$/.test(s);
export const fingerprintOf = async (k: Bytes, userId: string, orgId: string) => toHex(await sha256(concat(enc.encode(`knotwork fingerprint v1|${userId.toLowerCase()}|${orgId.toLowerCase()}|`), k))).slice(0, 16);
/** As a person reads it aloud: four groups of four. */
export const spoken = (fp: string) => fp.match(/.{1,4}/g)?.join(' ') ?? fp;

/** The salt every Knotwork passkey is asked to evaluate. The PRF value still differs per passkey and per site. */
export const prfSalt = () => sha256(enc.encode('knotwork partner key v1'));

async function wrappingKey(prf: Bytes): Promise<CryptoKey> {
  const base = await crypto.subtle.importKey('raw', prf, 'HKDF', false, ['deriveKey']);
  return crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(32), info: enc.encode('knotwork wrap v1') }, base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}
const WRAP_AAD = enc.encode('knotwork wrap v1');

/** K under the passkey's PRF value: base64url of a 12-byte iv, then the ciphertext. */
export async function wrapKey(prf: Bytes, k: Bytes): Promise<string> {
  if (k.length !== KEY_BYTES) throw new Error('a key is 32 bytes');
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: WRAP_AAD }, await wrappingKey(prf), k));
  return toB64(concat(iv, ct));
}
/** K back, or null when this PRF value is not the one it was wrapped under (AES-GCM fails loudly on a wrong key). */
export async function unwrapKey(prf: Bytes, wrapped: string): Promise<Bytes | null> {
  try {
    const raw = fromB64(wrapped);
    const k = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: raw.slice(0, 12), additionalData: WRAP_AAD }, await wrappingKey(prf), raw.slice(12)));
    return k.length === KEY_BYTES ? k : null;
  } catch {
    return null;
  }
}

const EC = { name: 'ECDH', namedCurve: 'P-256' } as const;
const sealAad = (userId: string) => enc.encode(`knotwork enrol v1|${userId.toLowerCase()}`);
async function sealKey(shared: ArrayBuffer, epk: Bytes, usage: KeyUsage): Promise<CryptoKey> {
  const base = await crypto.subtle.importKey('raw', shared, 'HKDF', false, ['deriveKey']);
  return crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: epk, info: enc.encode('knotwork enrol v1') }, base, { name: 'AES-GCM', length: 256 }, false, [usage]);
}

/**
 * K sealed to the operator's public key (base64url of the raw 65-byte P-256 point), bound to this user id: base64url
 * of the 65-byte ephemeral public key, a 12-byte iv, then the ciphertext. Only the operator's private key opens it.
 */
export async function sealToOperator(operatorPublicKey: string, k: Bytes, userId: string): Promise<string> {
  if (k.length !== KEY_BYTES) throw new Error('a key is 32 bytes');
  const pub = await crypto.subtle.importKey('raw', fromB64(operatorPublicKey), EC, false, []);
  const eph = await crypto.subtle.generateKey(EC, true, ['deriveBits']);
  const epk = new Uint8Array(await crypto.subtle.exportKey('raw', eph.publicKey));
  const shared = await crypto.subtle.deriveBits({ name: 'ECDH', public: pub }, eph.privateKey, 256);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: sealAad(userId) }, await sealKey(shared, epk, 'encrypt'), k));
  return toB64(concat(epk, iv, ct));
}
/** The operator's half: K, or null when the blob was not sealed to this key, for this user, or was altered. */
export async function openSealed(operatorPrivateKey: CryptoKey, sealed: string, userId: string): Promise<Bytes | null> {
  try {
    const raw = fromB64(sealed);
    const epk = raw.slice(0, 65);
    const pub = await crypto.subtle.importKey('raw', epk, EC, false, []);
    const shared = await crypto.subtle.deriveBits({ name: 'ECDH', public: pub }, operatorPrivateKey, 256);
    const k = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: raw.slice(65, 77), additionalData: sealAad(userId) }, await sealKey(shared, epk, 'decrypt'), raw.slice(77)));
    return k.length === KEY_BYTES ? k : null;
  } catch {
    return null;
  }
}
export const importOperatorPrivateKey = (jwk: JsonWebKey) => crypto.subtle.importKey('jwk', jwk, EC, false, ['deriveBits']);
/** A valid operator public key: 65 bytes, uncompressed, on the curve (the import refuses anything else). */
export async function isOperatorPublicKey(s: string): Promise<boolean> {
  try {
    await crypto.subtle.importKey('raw', fromB64(s), EC, false, []);
    return fromB64(s).length === 65;
  } catch {
    return false;
  }
}
