// End-to-end encryption primitives. Runs unchanged in browsers and Node >= 20 (globalThis.crypto).
// ECDH P-256 -> HKDF-SHA256 -> AES-GCM-256 with a unique 96-bit IV per message.
import type { EncryptedEnvelope } from './protocol';

const subtle = () => {
  const s = globalThis.crypto?.subtle;
  if (!s) throw new Error('Web Crypto unavailable: FlowEra requires a secure context (HTTPS or localhost).');
  return s;
};

const enc = new TextEncoder();
const dec = new TextDecoder();

export function bytesToB64(bytes: Uint8Array): string {
  let s = '';
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    s += String.fromCharCode(...bytes.subarray(i, i + step));
  }
  return btoa(s);
}

export function b64ToBytes(b64: string): Uint8Array {
  const s = atob(b64);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

export async function generateDeviceKeyPair(extractablePrivate = false): Promise<CryptoKeyPair> {
  return subtle().generateKey({ name: 'ECDH', namedCurve: 'P-256' }, extractablePrivate, ['deriveBits']) as Promise<CryptoKeyPair>;
}

export async function exportPublicJwk(key: CryptoKey): Promise<JsonWebKey> {
  const jwk = await subtle().exportKey('jwk', key);
  return { kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y };
}

export async function importPublicJwk(jwk: JsonWebKey): Promise<CryptoKey> {
  if (jwk.kty !== 'EC' || jwk.crv !== 'P-256' || !jwk.x || !jwk.y) throw new Error('Invalid P-256 public key');
  return subtle().importKey('jwk', { kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y, ext: true }, { name: 'ECDH', namedCurve: 'P-256' }, true, []);
}

/** Short human-verifiable fingerprint of a public key (shown on both screens during pairing). */
export async function publicKeyFingerprint(jwk: JsonWebKey): Promise<string> {
  const digest = new Uint8Array(await subtle().digest('SHA-256', enc.encode(`${jwk.crv}:${jwk.x}:${jwk.y}`)));
  const hex = Array.from(digest.slice(0, 4), (b) => b.toString(16).padStart(2, '0')).join('').toUpperCase();
  return `${hex.slice(0, 4)} ${hex.slice(4, 8)}`;
}

/**
 * Derive the pairwise AES-GCM-256 key for two devices. Both sides derive the identical key because
 * the HKDF salt is built from the sorted pair of device ids.
 */
export async function deriveSessionKey(
  myPrivateKey: CryptoKey,
  peerPublicJwk: JsonWebKey,
  myDeviceId: string,
  peerDeviceId: string,
): Promise<CryptoKey> {
  const peerPub = await importPublicJwk(peerPublicJwk);
  const shared = await subtle().deriveBits({ name: 'ECDH', public: peerPub }, myPrivateKey, 256);
  const hkdfKey = await subtle().importKey('raw', shared, 'HKDF', false, ['deriveKey']);
  const salt = enc.encode([myDeviceId, peerDeviceId].sort().join('|'));
  return subtle().deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt, info: enc.encode('flowera-interconnectx/e2ee/v1') },
    hkdfKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

export async function encryptBytes(key: CryptoKey, data: Uint8Array, aad?: Uint8Array): Promise<{ iv: Uint8Array; ct: Uint8Array }> {
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(
    await subtle().encrypt({ name: 'AES-GCM', iv, ...(aad ? { additionalData: aad as BufferSource } : {}) }, key, data as BufferSource),
  );
  return { iv, ct };
}

export async function decryptBytes(key: CryptoKey, iv: Uint8Array, ct: Uint8Array, aad?: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(
    await subtle().decrypt({ name: 'AES-GCM', iv: iv as BufferSource, ...(aad ? { additionalData: aad as BufferSource } : {}) }, key, ct as BufferSource),
  );
}

/** Encrypt a JSON payload. The event name is bound as AAD so ciphertexts cannot be replayed as another RPC. */
export async function sealJson(key: CryptoKey, from: string, to: string, event: string, payload: unknown): Promise<EncryptedEnvelope> {
  const { iv, ct } = await encryptBytes(key, enc.encode(JSON.stringify(payload)), enc.encode(`${event}|${from}|${to}`));
  return { from, to, iv: bytesToB64(iv), ct: bytesToB64(ct) };
}

export async function openJson<T>(key: CryptoKey, event: string, env: EncryptedEnvelope): Promise<T> {
  const pt = await decryptBytes(key, b64ToBytes(env.iv), b64ToBytes(env.ct), enc.encode(`${event}|${env.from}|${env.to}`));
  return JSON.parse(dec.decode(pt)) as T;
}

/** Relay chunk framing: 12-byte IV || ciphertext. */
export async function sealChunk(key: CryptoKey, transferId: string, index: number, data: Uint8Array): Promise<Uint8Array> {
  const { iv, ct } = await encryptBytes(key, data, enc.encode(`chunk|${transferId}|${index}`));
  const out = new Uint8Array(12 + ct.length);
  out.set(iv, 0);
  out.set(ct, 12);
  return out;
}

export async function openChunk(key: CryptoKey, transferId: string, index: number, framed: Uint8Array): Promise<Uint8Array> {
  return decryptBytes(key, framed.subarray(0, 12), framed.subarray(12), enc.encode(`chunk|${transferId}|${index}`));
}

export function randomId(bytes = 16): string {
  const b = globalThis.crypto.getRandomValues(new Uint8Array(bytes));
  return Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
}
