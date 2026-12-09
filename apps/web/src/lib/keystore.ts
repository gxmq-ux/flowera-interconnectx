import { deriveSessionKey, exportPublicJwk, generateDeviceKeyPair } from '@flowera/shared';

const DB_NAME = 'flowera_keystore_v1';
const STORE = 'keys';

interface StoredIdentity {
  id: string; // 'pending' before deviceId is assigned, or the real deviceId UUID
  privateKey: CryptoKey;
  publicKey: CryptoKey;
  publicKeyJwk: JsonWebKey;
  createdAt: number;
}

function openKeyDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains(STORE)) {
        req.result.createObjectStore(STORE, { keyPath: 'id' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function idbGet(id: string): Promise<StoredIdentity | undefined> {
  const db = await openKeyDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, 'readonly');
    const r = tx.objectStore(STORE).get(id);
    r.onsuccess = () => resolve(r.result as StoredIdentity | undefined);
    r.onerror = () => reject(r.error);
  });
}

async function idbPut(entry: StoredIdentity): Promise<void> {
  const db = await openKeyDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, 'readwrite');
    tx.objectStore(STORE).put(entry);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

async function idbDel(id: string): Promise<void> {
  const db = await openKeyDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, 'readwrite');
    tx.objectStore(STORE).delete(id);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

/**
 * Generates a fresh non-extractable ECDH P-256 keypair inside Web Crypto + IndexedDB,
 * returning its public JWK for pairing or registration.
 */
export async function preparePendingIdentity(): Promise<{ publicKeyJwk: JsonWebKey; commit: (deviceId: string) => Promise<void> }> {
  const kp = await generateDeviceKeyPair(false); // private key is non-extractable
  const publicKeyJwk = await exportPublicJwk(kp.publicKey);
  const pending: StoredIdentity = {
    id: 'pending',
    privateKey: kp.privateKey,
    publicKey: kp.publicKey,
    publicKeyJwk,
    createdAt: Date.now(),
  };
  await idbPut(pending);
  return {
    publicKeyJwk,
    commit: async (deviceId: string) => {
      await idbPut({ ...pending, id: deviceId });
      await idbDel('pending');
      sessionKeyCache.clear();
    },
  };
}

export async function loadDeviceIdentity(deviceId: string): Promise<StoredIdentity | null> {
  return (await idbGet(deviceId)) ?? null;
}

export async function deleteDeviceIdentity(deviceId: string): Promise<void> {
  sessionKeyCache.clear();
  await idbDel(deviceId);
}

const sessionKeyCache = new Map<string, Promise<CryptoKey>>();

export async function getPairwiseKey(
  myDeviceId: string,
  peerDeviceId: string,
  peerPublicJwk: JsonWebKey,
): Promise<CryptoKey> {
  const cacheKey = `${myDeviceId}|${peerDeviceId}|${peerPublicJwk.x}`;
  let existing = sessionKeyCache.get(cacheKey);
  if (!existing) {
    existing = (async () => {
      const id = await loadDeviceIdentity(myDeviceId);
      if (!id) throw new Error('Local ECDH private key missing from IndexedDB for this device.');
      return deriveSessionKey(id.privateKey, peerPublicJwk, myDeviceId, peerDeviceId);
    })();
    sessionKeyCache.set(cacheKey, existing);
  }
  return existing;
}
