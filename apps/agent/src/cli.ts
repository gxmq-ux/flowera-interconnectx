#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import clipboard from 'clipboardy';
import { io } from 'socket.io-client';
import si from 'systeminformation';
import {
  deriveSessionKey,
  exportPublicJwk,
  generateDeviceKeyPair,
  HEARTBEAT_INTERVAL_MS,
  openChunk,
  openJson,
  publicKeyFingerprint,
  sealJson,
  type AgentTelemetry,
  type ClipboardPayload,
  type DeviceDTO,
  type EncryptedEnvelope,
  type OsFamily,
  type RelayOfferPayload,
} from '@flowera/shared';

interface AgentStore {
  serverUrl: string;
  deviceId: string;
  deviceToken: string;
  deviceName: string;
  privateKeyJwk: JsonWebKey;
  publicKeyJwk: JsonWebKey;
}

const CONFIG_DIR = process.env.FLOWERA_AGENT_HOME
  ? path.resolve(process.env.FLOWERA_AGENT_HOME)
  : path.join(os.homedir(), '.flowera');
const KEYSTORE_PATH = path.join(CONFIG_DIR, 'agent-identity.json');
const DOWNLOAD_DIR = path.join(os.homedir(), 'Downloads', 'FlowEra');

function detectHostOs(): OsFamily {
  switch (process.platform) {
    case 'darwin':
      return 'APPLE_MACOS';
    case 'win32':
      return 'WINDOWS';
    case 'linux':
      return 'LINUX';
    default:
      return 'WEB_GENERIC';
  }
}

function openExternalUrl(url: string) {
  if (!/^https?:\/\//i.test(url)) return;
  if (process.platform === 'win32') {
    spawn('cmd', ['/c', 'start', '', url], { detached: true, stdio: 'ignore' }).unref();
  } else if (process.platform === 'darwin') {
    spawn('open', [url], { detached: true, stdio: 'ignore' }).unref();
  } else {
    spawn('xdg-open', [url], { detached: true, stdio: 'ignore' }).unref();
  }
}

function playNativeBeacon(): boolean {
  try {
    if (process.platform === 'win32') {
      spawn('powershell', ['-NoProfile', '-Command', '[console]::beep(880,160);[console]::beep(1318,160);[console]::beep(1760,220)'], {
        detached: true,
        stdio: 'ignore',
      }).unref();
      return true;
    }
    if (process.platform === 'darwin') {
      spawn('afplay', ['/System/Library/Sounds/Glass.aiff'], { detached: true, stdio: 'ignore' }).unref();
      return true;
    }
    process.stdout.write('\x07');
    return true;
  } catch {
    return false;
  }
}

async function collectAgentTelemetry(): Promise<AgentTelemetry> {
  const [osInfo, cpuInfo, load, temp, mem, fsSize, graphics, netStats, bat] = await Promise.all([
    si.osInfo(),
    si.cpu(),
    si.currentLoad(),
    si.cpuTemperature(),
    si.mem(),
    si.fsSize(),
    si.graphics(),
    si.networkStats(),
    si.battery(),
  ]);

  const primaryNet = netStats.find((n) => (n.rx_sec ?? 0) > 0 || (n.tx_sec ?? 0) > 0) ?? netStats[0];

  return {
    source: 'agent',
    at: Date.now(),
    os: {
      platform: osInfo.platform,
      distro: osInfo.distro,
      release: osInfo.release,
      hostname: osInfo.hostname,
      arch: osInfo.arch,
    },
    cpu: {
      loadPercent: Number.isFinite(load.currentLoad) ? load.currentLoad : 0,
      cores: cpuInfo.cores || os.cpus().length,
      brand: cpuInfo.brand || os.cpus()[0]?.model || 'CPU',
      speedGhz: cpuInfo.speed || 0,
      temperatureC: typeof temp.main === 'number' && temp.main > 0 ? temp.main : null,
    },
    memory: {
      usedBytes: mem.active || mem.used,
      totalBytes: mem.total,
    },
    disks: fsSize.slice(0, 4).map((d) => ({
      mount: d.mount,
      usedBytes: d.used,
      sizeBytes: d.size,
    })),
    gpus: graphics.controllers.slice(0, 2).map((g) => ({
      model: g.model,
      loadPercent: typeof g.utilizationGpu === 'number' ? g.utilizationGpu : null,
      vramUsedMb: typeof g.memoryUsed === 'number' ? g.memoryUsed : null,
      vramTotalMb: typeof g.memoryTotal === 'number' ? g.memoryTotal : (typeof g.vram === 'number' ? g.vram : null),
    })),
    network: {
      rxBytesPerSec: Math.max(0, primaryNet?.rx_sec ?? 0),
      txBytesPerSec: Math.max(0, primaryNet?.tx_sec ?? 0),
      iface: primaryNet?.iface ?? 'eth0',
    },
    battery: {
      hasBattery: bat.hasBattery,
      percent: bat.hasBattery ? bat.percent : null,
      isCharging: bat.hasBattery ? bat.isCharging : null,
    },
    uptimeSec: os.uptime(),
  };
}

function parseFlags(argv: string[]) {
  const positional: string[] = [];
  const flags: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const k = a.slice(2);
      flags[k] = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : 'true';
    } else {
      positional.push(a);
    }
  }
  return { positional, flags };
}

async function cmdPair(code: string, serverUrl: string, customName?: string) {
  if (!code || code.replace(/\D/g, '').length !== 8) {
    console.error('Usage: flowera-agent pair <XXXX-XXXX> [--server http://localhost:4000] [--name "My Workstation"]');
    process.exit(1);
  }
  const cleanServer = serverUrl.replace(/\/$/, '');
  const kp = await generateDeviceKeyPair(true);
  const publicKeyJwk = await exportPublicJwk(kp.publicKey);
  const privateKeyJwk = await crypto.subtle.exportKey('jwk', kp.privateKey);
  const deviceName = customName || `${os.hostname()} · Agent`;

  const res = await fetch(`${cleanServer}/api/pairing/complete`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      code,
      name: deviceName,
      osFamily: detectHostOs(),
      deviceType: 'DESKTOP',
      clientMode: 'COMPANION_AGENT',
      publicKeyJwk,
      capabilities: {
        geolocation: false,
        battery: true,
        deviceMemory: true,
        jsHeap: false,
        storageEstimate: true,
        networkInfo: true,
        clipboardRead: true,
        clipboardWrite: true,
        webrtc: false,
        camera: false,
        screenShare: false,
        notifications: true,
        webAudio: true,
        nativeTelemetry: true,
        agentVersion: '1.0.0',
      },
    }),
  });

  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    console.error(`Pairing failed (${res.status}):`, (err as { message?: string }).message ?? err);
    process.exit(1);
  }

  const data = (await res.json()) as { device: DeviceDTO; deviceToken: string; fingerprint: string };
  mkdirSync(CONFIG_DIR, { recursive: true });
  const saved: AgentStore = {
    serverUrl: cleanServer,
    deviceId: data.device.id,
    deviceToken: data.deviceToken,
    deviceName: data.device.name,
    privateKeyJwk,
    publicKeyJwk,
  };
  writeFileSync(KEYSTORE_PATH, JSON.stringify(saved, null, 2), { mode: 0o600 });
  console.log(`Paired FlowEra Companion Agent as "${saved.deviceName}" (${saved.deviceId})`);
  console.log(`ECDH P-256 Key Fingerprint: ${data.fingerprint || (await publicKeyFingerprint(publicKeyJwk))}`);
  console.log(`Saved credentials to ${KEYSTORE_PATH}`);
}

async function cmdRun() {
  if (!existsSync(KEYSTORE_PATH)) {
    console.error(`No paired identity found at ${KEYSTORE_PATH}. Run "pair <XXXX-XXXX>" first.`);
    process.exit(1);
  }
  const store = JSON.parse(readFileSync(KEYSTORE_PATH, 'utf8')) as AgentStore;
  const privateKey = await crypto.subtle.importKey(
    'jwk',
    store.privateKeyJwk,
    { name: 'ECDH', namedCurve: 'P-256' },
    false,
    ['deriveBits'],
  );

  // Prime systeminformation network delta counters
  await si.networkStats().catch(() => {});

  const peerKeys = new Map<string, CryptoKey>();
  async function getPeerKey(peerId: string): Promise<CryptoKey> {
    if (peerKeys.has(peerId)) return peerKeys.get(peerId)!;
    const res = await fetch(`${store.serverUrl}/api/devices`, {
      headers: { Authorization: `Device ${store.deviceToken}` },
    });
    if (!res.ok) throw new Error(`Could not fetch mesh peers (${res.status})`);
    const { devices } = (await res.json()) as { devices: DeviceDTO[] };
    const peer = devices.find((d) => d.id === peerId);
    if (!peer) throw new Error(`Peer ${peerId} not in mesh`);
    const k = await deriveSessionKey(privateKey, peer.publicKeyJwk, store.deviceId, peer.id);
    peerKeys.set(peerId, k);
    return k;
  }

  const sock = io(store.serverUrl, {
    auth: { deviceToken: store.deviceToken },
    transports: ['websocket', 'polling'],
  });

  const subscribers = new Map<string, number>();

  async function sendEnc(to: string, event: string, payload: unknown, rid?: string) {
    const k = await getPeerKey(to);
    const env = await sealJson(k, store.deviceId, to, event, payload);
    sock.emit(event, { to, rid, env });
  }

  sock.on('connect', () => {
    console.log(`[agent] Connected to ${store.serverUrl} as "${store.deviceName}" (${store.deviceId})`);
    sock.emit('device:heartbeat', { nativeTelemetry: true, clipboardRead: true, clipboardWrite: true, agentVersion: '1.0.0' });
  });

  setInterval(() => {
    if (sock.connected) {
      sock.emit('device:heartbeat', { nativeTelemetry: true, clipboardRead: true, clipboardWrite: true, agentVersion: '1.0.0' });
    }
  }, HEARTBEAT_INTERVAL_MS).unref();

  setInterval(async () => {
    const now = Date.now();
    if (subscribers.size === 0) return;
    const snap = await collectAgentTelemetry();
    for (const [peerId, exp] of subscribers) {
      if (exp <= now) {
        subscribers.delete(peerId);
        continue;
      }
      await sendEnc(peerId, 'rpc:telemetry:update', snap).catch(() => {});
    }
  }, 3000).unref();

  sock.on('device:revoked', () => {
    console.log('[agent] Device credential was revoked by user. Exiting.');
    process.exit(0);
  });

  sock.on('rpc:ping', async (msg: { from: string; rid?: string; env: EncryptedEnvelope }) => {
    const k = await getPeerKey(msg.from);
    const d = await openJson<{ sentAt: number }>(k, 'rpc:ping', msg.env);
    await sendEnc(msg.from, 'rpc:pong', { sentAt: d.sentAt }, msg.rid);
  });

  sock.on('rpc:telemetry:subscribe', async (msg: { from: string; env: EncryptedEnvelope }) => {
    const k = await getPeerKey(msg.from);
    await openJson(k, 'rpc:telemetry:subscribe', msg.env);
    subscribers.set(msg.from, Date.now() + 45_000);
    const snap = await collectAgentTelemetry();
    await sendEnc(msg.from, 'rpc:telemetry:update', snap);
  });

  sock.on('rpc:telemetry:unsubscribe', (msg: { from: string }) => {
    subscribers.delete(msg.from);
  });

  sock.on('rpc:clipboard:push', async (msg: { from: string; env: EncryptedEnvelope }) => {
    const k = await getPeerKey(msg.from);
    const clip = await openJson<ClipboardPayload>(k, 'rpc:clipboard:push', msg.env);
    if (clip.kind === 'text' && clip.text !== undefined) {
      await clipboard.write(clip.text);
      console.log(`[agent] Wrote ${clip.text.length} chars to native OS clipboard`);
    }
  });

  sock.on('rpc:clipboard:pull', async (msg: { from: string; rid?: string; env: EncryptedEnvelope }) => {
    const k = await getPeerKey(msg.from);
    await openJson(k, 'rpc:clipboard:pull', msg.env);
    try {
      const text = await clipboard.read();
      await sendEnc(msg.from, 'rpc:clipboard:pull:response', { kind: 'text', text, at: Date.now() }, msg.rid);
    } catch (e) {
      await sendEnc(msg.from, 'rpc:clipboard:pull:response', { error: (e as Error).message }, msg.rid);
    }
  });

  sock.on('rpc:handoff:open', async (msg: { from: string; env: EncryptedEnvelope }) => {
    const k = await getPeerKey(msg.from);
    const data = await openJson<{ url: string }>(k, 'rpc:handoff:open', msg.env);
    console.log(`[agent] Opening handed-off URL: ${data.url}`);
    openExternalUrl(data.url);
  });

  sock.on('rpc:find:ring', async (msg: { from: string; rid?: string; env: EncryptedEnvelope }) => {
    const k = await getPeerKey(msg.from);
    await openJson(k, 'rpc:find:ring', msg.env);
    const played = playNativeBeacon();
    await sendEnc(msg.from, 'rpc:find:ring:ack', { played, at: Date.now() }, msg.rid);
  });

  sock.on('rpc:location:request', async (msg: { from: string; rid?: string; env: EncryptedEnvelope }) => {
    const k = await getPeerKey(msg.from);
    await openJson(k, 'rpc:location:request', msg.env);
    await sendEnc(
      msg.from,
      'rpc:location:response',
      { ok: false, reason: 'UNSUPPORTED', message: 'Headless Companion Agent does not query GPS hardware directly; open the web PWA for geolocation.' },
      msg.rid,
    );
  });

  sock.on('rpc:transfer:relay-offer', async (msg: { from: string; env: EncryptedEnvelope }) => {
    const k = await getPeerKey(msg.from);
    const offer = await openJson<RelayOfferPayload>(k, 'rpc:transfer:relay-offer', msg.env);
    console.log(`[agent] Receiving encrypted file "${offer.name}" (${offer.size} bytes)…`);
    const hash = createHash('sha256');
    const parts: Buffer[] = [];
    for (let i = 0; i < offer.chunkCount; i++) {
      const r = await fetch(`${store.serverUrl}/api/transfers/relay/${offer.transferId}/${i}`, {
        headers: { Authorization: `Device ${store.deviceToken}` },
      });
      if (!r.ok) throw new Error(`Chunk ${i} download failed (${r.status})`);
      const pt = await openChunk(k, offer.transferId, i, new Uint8Array(await r.arrayBuffer()));
      const buf = Buffer.from(pt);
      hash.update(buf);
      parts.push(buf);
    }
    const digest = hash.digest('hex');
    if (digest !== offer.sha256) {
      console.error(`[agent] SHA-256 mismatch on ${offer.name}`);
      return;
    }
    mkdirSync(DOWNLOAD_DIR, { recursive: true });
    const safeName = path.basename(offer.name);
    const dest = path.join(DOWNLOAD_DIR, safeName);
    writeFileSync(dest, Buffer.concat(parts));
    await fetch(`${store.serverUrl}/api/transfers/${offer.transferId}`, {
      method: 'PATCH',
      headers: { Authorization: `Device ${store.deviceToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'COMPLETED', sha256: digest }),
    }).catch(() => {});
    console.log(`[agent] Saved verified file -> ${dest} (SHA-256: ${digest.slice(0, 16)}…)`);
  });
}

async function main() {
  const { positional, flags } = parseFlags(process.argv.slice(2));
  const cmd = positional[0];
  if (cmd === 'pair') {
    await cmdPair(positional[1] ?? flags.code ?? '', flags.server ?? 'http://localhost:4000', flags.name);
    if (flags.run === 'true') await cmdRun();
    else process.exit(0);
  } else if (cmd === 'run' || !cmd) {
    await cmdRun();
  } else {
    console.log('Commands:\n  pair <XXXX-XXXX> [--server http://localhost:4000] [--name "Workstation"]\n  run');
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
