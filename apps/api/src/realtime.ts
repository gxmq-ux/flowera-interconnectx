import type { Server as HttpServer } from 'node:http';
import { Server } from 'socket.io';
import { RELAY_EVENTS, type RelayMessage } from '@flowera/shared';
import { deviceConnectionCount, emitToUser, setIo, trackDeviceSocket } from './bus';
import { config } from './config';
import { db } from './db';
import { sendPush } from './push';
import { resolvePrincipal } from './security';

const ownerCache = new Map<string, string>();
export function invalidateDeviceOwner(deviceId: string) {
  ownerCache.delete(deviceId);
}
async function deviceOwner(deviceId: string): Promise<string | null> {
  if (ownerCache.has(deviceId)) return ownerCache.get(deviceId)!;
  if (!/^[0-9a-f-]{36}$/i.test(deviceId)) return null;
  const { rows } = await db().query<{ user_id: string }>('SELECT user_id FROM devices WHERE id = $1', [deviceId]);
  if (!rows[0]) return null;
  ownerCache.set(deviceId, rows[0].user_id);
  return rows[0].user_id;
}

function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (header ?? '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

const MAX_ENVELOPE_CHARS = 12 * 1024 * 1024;

export function initRealtime(servers: HttpServer[]) {
  const io = new Server({
    cors: config.isProd ? undefined : { origin: [config.devWebOrigin], credentials: true },
    maxHttpBufferSize: 16 * 1024 * 1024,
    pingInterval: 10_000,
    pingTimeout: 8_000,
  });
  for (const s of servers) io.attach(s);
  setIo(io);

  // Handshake authentication: session cookie and/or device credential (cookie or agent bearer).
  io.use(async (socket, next) => {
    try {
      const cookies = parseCookies(socket.handshake.headers.cookie);
      const bearer = typeof socket.handshake.auth?.deviceToken === 'string' ? `Device ${socket.handshake.auth.deviceToken}` : undefined;
      const p = await resolvePrincipal(cookies, bearer);
      if (!p) return next(new Error('UNAUTHENTICATED'));
      socket.data.principal = p;
      next();
    } catch (e) {
      next(e as Error);
    }
  });

  io.on('connection', async (socket) => {
    const { userId, deviceId } = socket.data.principal as { userId: string; deviceId: string | null };
    socket.join(`user:${userId}`);

    if (deviceId) {
      socket.join(`device:${deviceId}`);
      if (trackDeviceSocket(deviceId, 1) === 1) {
        const { rows } = await db().query<{ last_seen_at: Date }>(
          'UPDATE devices SET is_online = true, last_seen_at = now() WHERE id = $1 RETURNING last_seen_at',
          [deviceId],
        );
        if (rows[0]) emitToUser(userId, 'device:presence', { deviceId, isOnline: true, lastSeenAt: new Date(rows[0].last_seen_at).toISOString() });
      }
    }
    socket.emit('session:ready', { userId, deviceId });

    socket.on('device:heartbeat', async (caps: unknown) => {
      if (!deviceId) return;
      const capabilities = caps && typeof caps === 'object' ? caps : {};
      const json = JSON.stringify(capabilities);
      if (json.length > 8192) return;
      const { rows } = await db().query<{ last_seen_at: Date }>(
        'UPDATE devices SET is_online = true, last_seen_at = now(), capabilities_json = $2 WHERE id = $1 RETURNING last_seen_at',
        [deviceId, json],
      );
      if (rows[0]) emitToUser(userId, 'device:presence', { deviceId, isOnline: true, lastSeenAt: new Date(rows[0].last_seen_at).toISOString(), capabilities });
    });

    // Opaque device-to-device relay. The server checks ownership and routing metadata only;
    // payloads are AES-GCM ciphertext the server cannot read.
    for (const event of RELAY_EVENTS) {
      socket.on(event, async (msg: RelayMessage, ack?: (r: unknown) => void) => {
        const reply = typeof ack === 'function' ? ack : () => {};
        try {
          if (!deviceId) return reply({ delivered: false, reason: 'NOT_A_DEVICE' });
          if (!msg || typeof msg.to !== 'string' || !msg.env || typeof msg.env.ct !== 'string') return reply({ delivered: false, reason: 'BAD_MESSAGE' });
          if (msg.env.ct.length > MAX_ENVELOPE_CHARS) return reply({ delivered: false, reason: 'TOO_LARGE' });
          if (msg.env.from !== deviceId || msg.env.to !== msg.to) return reply({ delivered: false, reason: 'ROUTING_MISMATCH' });
          if ((await deviceOwner(msg.to)) !== userId || (await deviceOwner(deviceId)) !== userId) return reply({ delivered: false, reason: 'FORBIDDEN' });

          if (event === 'rpc:location:response') {
            await db().query('UPDATE devices SET last_location_enc = $1 WHERE id = $2', [JSON.stringify(msg.env), deviceId]);
          }
          if (deviceConnectionCount(msg.to) === 0) {
            if (event === 'rpc:notify') {
              const pushed = await sendPush(msg.to, deviceId);
              return reply({ delivered: false, reason: 'OFFLINE', pushed });
            }
            return reply({ delivered: false, reason: 'OFFLINE' });
          }
          socket.to(`device:${msg.to}`).emit(event, { from: deviceId, rid: msg.rid, env: msg.env });
          reply({ delivered: true });
        } catch (e) {
          reply({ delivered: false, reason: 'SERVER_ERROR' });
          console.error(`[relay] ${event}`, e);
        }
      });
    }

    socket.on('disconnect', async () => {
      if (!deviceId) return;
      if (trackDeviceSocket(deviceId, -1) === 0) {
        const { rows } = await db().query<{ last_seen_at: Date }>(
          'UPDATE devices SET is_online = false, last_seen_at = now() WHERE id = $1 RETURNING last_seen_at',
          [deviceId],
        );
        if (rows[0]) emitToUser(userId, 'device:presence', { deviceId, isOnline: false, lastSeenAt: new Date(rows[0].last_seen_at).toISOString() });
      }
    });
  });

  return io;
}
