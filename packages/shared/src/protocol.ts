// Wire protocol shared by the web client, the API/signaling server and the companion agent.

export const OS_FAMILIES = ['APPLE_MACOS', 'APPLE_IOS', 'WINDOWS', 'ANDROID', 'LINUX', 'WEB_GENERIC'] as const;
export type OsFamily = (typeof OS_FAMILIES)[number];

export const DEVICE_TYPES = ['DESKTOP', 'MOBILE', 'TABLET', 'BROWSER'] as const;
export type DeviceType = (typeof DEVICE_TYPES)[number];

export const CLIENT_MODES = ['WEB_PWA', 'COMPANION_AGENT'] as const;
export type ClientMode = (typeof CLIENT_MODES)[number];

export type PlanTier = 'FREE' | 'PRO' | 'MESH';

export const PLAN_LIMITS: Record<PlanTier, { maxDevices: number; relayMaxBytes: number }> = {
  FREE: { maxDevices: 3, relayMaxBytes: 50 * 1024 * 1024 },
  PRO: { maxDevices: Number.POSITIVE_INFINITY, relayMaxBytes: 10 * 1024 * 1024 * 1024 },
  MESH: { maxDevices: Number.POSITIVE_INFINITY, relayMaxBytes: 10 * 1024 * 1024 * 1024 },
};

/** Capability flags a device advertises in its heartbeat. Booleans only, never measurements. */
export interface DeviceCapabilities {
  geolocation: boolean;
  battery: boolean;
  deviceMemory: boolean;
  jsHeap: boolean;
  storageEstimate: boolean;
  networkInfo: boolean;
  clipboardRead: boolean;
  clipboardWrite: boolean;
  webrtc: boolean;
  camera: boolean;
  screenShare: boolean;
  notifications: boolean;
  webAudio: boolean;
  nativeTelemetry: boolean;
  userAgent?: string;
  agentVersion?: string;
}

export interface DeviceDTO {
  id: string;
  name: string;
  osFamily: OsFamily;
  deviceType: DeviceType;
  clientMode: ClientMode;
  publicKeyJwk: JsonWebKey;
  isOnline: boolean;
  lastSeenAt: string | null;
  capabilities: Partial<DeviceCapabilities>;
  lastLocationEnc: EncryptedEnvelope | null;
  createdAt: string;
}

export interface UserDTO {
  id: string;
  email: string;
  displayName: string;
  planTier: PlanTier;
  requestedPlan: PlanTier | null;
  createdAt: string;
}

/** AES-GCM ciphertext. iv = 96-bit, base64. ct = base64. `from`/`to` are device ids. */
export interface EncryptedEnvelope {
  from: string;
  to: string;
  iv: string;
  ct: string;
}

/** Every relayed RPC/signaling message. The server only reads routing metadata. */
export interface RelayMessage {
  /** Target device id. */
  to: string;
  /** Set by the server from the authenticated socket; clients cannot spoof it. */
  from?: string;
  /** Optional correlation id. */
  rid?: string;
  /** Encrypted body. */
  env: EncryptedEnvelope;
}

/** Events relayed device-to-device. The server validates both ends belong to the same user. */
export const RELAY_EVENTS = [
  'rpc:ping',
  'rpc:pong',
  'rpc:location:request',
  'rpc:location:response',
  'rpc:telemetry:subscribe',
  'rpc:telemetry:unsubscribe',
  'rpc:telemetry:update',
  'rpc:clipboard:push',
  'rpc:clipboard:pull',
  'rpc:clipboard:pull:response',
  'rpc:handoff:open',
  'rpc:find:ring',
  'rpc:find:ring:ack',
  'rpc:notify',
  'rpc:scratch:update',
  'rpc:media:request',
  'rpc:media:response',
  'rpc:media:stop',
  'rpc:transfer:relay-offer',
  'rpc:transfer:relay-status',
  'webrtc:offer',
  'webrtc:answer',
  'webrtc:ice-candidate',
  'webrtc:close',
] as const;
export type RelayEvent = (typeof RELAY_EVENTS)[number];

// ---- Server-emitted events ----
export interface DevicePresenceEvent {
  deviceId: string;
  isOnline: boolean;
  lastSeenAt: string;
  capabilities?: Partial<DeviceCapabilities>;
}

export type PairingStatus =
  | 'CREATED'
  | 'AWAITING_PEER'
  | 'KEY_EXCHANGE_VERIFIED'
  | 'PAIRED_ACTIVE'
  | 'EXPIRED'
  | 'REVOKED';

export interface PairingStatusEvent {
  pairingId: string;
  status: PairingStatus;
  deviceId?: string;
  fingerprint?: string;
}

// ---- Decrypted payload shapes ----
export interface LocationPayload {
  ok: true;
  lat: number;
  lng: number;
  accuracy: number;
  altitude: number | null;
  timestamp: number;
}
export interface LocationError {
  ok: false;
  reason: 'PERMISSION_DENIED' | 'POSITION_UNAVAILABLE' | 'TIMEOUT' | 'UNSUPPORTED';
  message: string;
}

export interface Metric<T> {
  /** 'ok' = real measurement, 'restricted' = API exists conceptually but this runtime blocks it. */
  status: 'ok' | 'restricted';
  value?: T;
  note?: string;
}

export interface WebTelemetry {
  source: 'browser';
  at: number;
  battery: Metric<{ level: number; charging: boolean; chargingTime: number | null; dischargingTime: number | null }>;
  deviceMemoryGb: Metric<number>;
  jsHeap: Metric<{ used: number; limit: number }>;
  logicalCores: Metric<number>;
  storage: Metric<{ usage: number; quota: number }>;
  network: Metric<{ effectiveType: string; downlinkMbps: number | null; rttMs: number | null; type?: string }>;
}

export interface AgentTelemetry {
  source: 'agent';
  at: number;
  os: { platform: string; distro: string; release: string; hostname: string; arch: string };
  cpu: { loadPercent: number; cores: number; brand: string; speedGhz: number; temperatureC: number | null };
  memory: { usedBytes: number; totalBytes: number };
  disks: Array<{ mount: string; usedBytes: number; sizeBytes: number }>;
  gpus: Array<{ model: string; loadPercent: number | null; vramUsedMb: number | null; vramTotalMb: number | null }>;
  network: { rxBytesPerSec: number; txBytesPerSec: number; iface: string };
  battery: { hasBattery: boolean; percent: number | null; isCharging: boolean | null };
  uptimeSec: number;
}

export type TelemetryPayload = WebTelemetry | AgentTelemetry;

export interface ClipboardPayload {
  kind: 'text' | 'image';
  text?: string;
  /** base64 PNG */
  imagePng?: string;
  at: number;
}

export interface RelayOfferPayload {
  transferId: string;
  name: string;
  size: number;
  mime: string;
  chunkCount: number;
  chunkSize: number;
  sha256: string;
}

export const FILE_CHUNK_SIZE = 64 * 1024;
export const RELAY_CHUNK_SIZE = 1024 * 1024;
export const PAIRING_TTL_SECONDS = 300;
export const HEARTBEAT_INTERVAL_MS = 15_000;
