import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  CLIENT_MODES, DEVICE_TYPES, OS_FAMILIES, PLAN_LIMITS,
  type ClientMode, type DeviceDTO, type DeviceType, type OsFamily, type PlanTier,
} from '@flowera/shared';
import { disconnectDevice, emitToDevice, emitToUser } from './bus';
import { db } from './db';
import { invalidateDeviceOwner } from './realtime';
import { DEVICE_COOKIE, randomToken, requireAuth, requireSession, setAuthCookie, sha256Hex } from './security';

export interface DeviceRow {
  id: string;
  user_id: string;
  name: string;
  os_family: OsFamily;
  device_type: DeviceType;
  client_mode: ClientMode;
  public_key_jwk: string;
  is_online: boolean;
  last_seen_at: Date | string | null;
  last_location_enc: string | null;
  capabilities_json: Record<string, unknown> | string;
  created_at: Date | string;
}

export const toDeviceDTO = (d: DeviceRow): DeviceDTO => ({
  id: d.id,
  name: d.name,
  osFamily: d.os_family,
  deviceType: d.device_type,
  clientMode: d.client_mode,
  publicKeyJwk: JSON.parse(d.public_key_jwk),
  isOnline: d.is_online,
  lastSeenAt: d.last_seen_at ? new Date(d.last_seen_at).toISOString() : null,
  capabilities: typeof d.capabilities_json === 'string' ? JSON.parse(d.capabilities_json) : d.capabilities_json ?? {},
  lastLocationEnc: d.last_location_enc ? JSON.parse(d.last_location_enc) : null,
  createdAt: new Date(d.created_at).toISOString(),
});

const DEVICE_COLS = 'id, user_id, name, os_family, device_type, client_mode, public_key_jwk, is_online, last_seen_at, last_location_enc, capabilities_json, created_at';

export interface NewDeviceInput {
  name: string;
  osFamily: OsFamily;
  deviceType: DeviceType;
  clientMode: ClientMode;
  publicKeyJwk: JsonWebKey;
  capabilities: Record<string, unknown>;
}

/** Validate untrusted device metadata and prove the public key is a real P-256 point. */
export async function parseDeviceInput(body: Record<string, unknown>): Promise<{ ok: true; value: NewDeviceInput } | { ok: false; error: string }> {
  const name = typeof body.name === 'string' ? body.name.trim().slice(0, 64) : '';
  if (!name) return { ok: false, error: 'Device name is required.' };
  const osFamily = body.osFamily as OsFamily;
  if (!OS_FAMILIES.includes(osFamily)) return { ok: false, error: 'Unknown OS family.' };
  const deviceType = body.deviceType as DeviceType;
  if (!DEVICE_TYPES.includes(deviceType)) return { ok: false, error: 'Unknown device type.' };
  const clientMode = (body.clientMode ?? 'WEB_PWA') as ClientMode;
  if (!CLIENT_MODES.includes(clientMode)) return { ok: false, error: 'Unknown client mode.' };
  const jwk = body.publicKeyJwk as JsonWebKey | undefined;
  try {
    if (!jwk || jwk.kty !== 'EC' || jwk.crv !== 'P-256' || typeof jwk.x !== 'string' || typeof jwk.y !== 'string') throw new Error();
    await crypto.subtle.importKey('jwk', { kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y }, { name: 'ECDH', namedCurve: 'P-256' }, true, []);
  } catch {
    return { ok: false, error: 'Public key is not a valid ECDH P-256 JWK.' };
  }
  const caps = body.capabilities && typeof body.capabilities === 'object' ? (body.capabilities as Record<string, unknown>) : {};
  return { ok: true, value: { name, osFamily, deviceType, clientMode, publicKeyJwk: { kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y }, capabilities: caps } };
}

export async function deviceLimitReached(userId: string): Promise<{ reached: boolean; max: number; plan: PlanTier }> {
  const { rows } = await db().query<{ plan_tier: PlanTier; n: string | number }>(
    'SELECT u.plan_tier, (SELECT count(*) FROM devices d WHERE d.user_id = u.id) AS n FROM users u WHERE u.id = $1',
    [userId],
  );
  const plan = rows[0].plan_tier;
  const max = PLAN_LIMITS[plan].maxDevices;
  return { reached: Number(rows[0].n) >= max, max, plan };
}

/** Insert a device and return its one-time credential (only the SHA-256 hash is stored). */
export async function insertDevice(userId: string, d: NewDeviceInput) {
  const deviceToken = randomToken(32);
  const { rows } = await db().query<DeviceRow>(
    `INSERT INTO devices (user_id, name, os_family, device_type, client_mode, public_key_jwk, device_secret_hash, capabilities_json, last_seen_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, now()) RETURNING ${DEVICE_COLS}`,
    [userId, d.name, d.osFamily, d.deviceType, d.clientMode, JSON.stringify(d.publicKeyJwk), sha256Hex(deviceToken), JSON.stringify(d.capabilities)],
  );
  return { device: rows[0], deviceToken };
}

export function issueDeviceCookie(req: FastifyRequest, reply: FastifyReply, token: string) {
  setAuthCookie(req, reply, DEVICE_COOKIE, token, 400 * 86400);
}

async function ownedDevice(userId: string, id: string) {
  if (!/^[0-9a-f-]{36}$/i.test(id)) return null;
  const { rows } = await db().query<DeviceRow>(`SELECT ${DEVICE_COLS} FROM devices WHERE id = $1 AND user_id = $2`, [id, userId]);
  return rows[0] ?? null;
}

export async function deviceRoutes(app: FastifyInstance) {
  app.get('/api/devices', { preHandler: requireAuth }, async (req) => {
    const { rows } = await db().query<DeviceRow>(`SELECT ${DEVICE_COLS} FROM devices WHERE user_id = $1 ORDER BY created_at ASC`, [req.principal!.userId]);
    return { devices: rows.map(toDeviceDTO), currentDeviceId: req.principal!.deviceId };
  });

  app.post('/api/devices/register-current', { preHandler: requireSession }, async (req, reply) => {
    const p = req.principal!;
    if (p.deviceId) return reply.code(409).send({ error: 'ALREADY_REGISTERED', deviceId: p.deviceId });
    const parsed = await parseDeviceInput({ ...(req.body as object), clientMode: 'WEB_PWA' });
    if (!parsed.ok) return reply.code(400).send({ error: 'INVALID_DEVICE', message: parsed.error });
    const lim = await deviceLimitReached(p.userId);
    if (lim.reached) return reply.code(402).send({ error: 'DEVICE_LIMIT', message: `The ${lim.plan} plan allows ${lim.max} devices. Unpair one or upgrade to Pro.` });
    const { device, deviceToken } = await insertDevice(p.userId, parsed.value);
    issueDeviceCookie(req, reply, deviceToken);
    const dto = toDeviceDTO(device);
    emitToUser(p.userId, 'device:paired', { device: dto, via: 'register-current' });
    return reply.code(201).send({ device: dto });
  });

  app.patch('/api/devices/:id', { preHandler: requireAuth }, async (req, reply) => {
    const d = await ownedDevice(req.principal!.userId, (req.params as { id: string }).id);
    if (!d) return reply.code(404).send({ error: 'NOT_FOUND' });
    const { name } = (req.body ?? {}) as { name?: unknown };
    if (typeof name !== 'string' || !name.trim()) return reply.code(400).send({ error: 'INVALID_NAME' });
    const { rows } = await db().query<DeviceRow>(`UPDATE devices SET name = $1 WHERE id = $2 RETURNING ${DEVICE_COLS}`, [name.trim().slice(0, 64), d.id]);
    const dto = toDeviceDTO(rows[0]);
    emitToUser(req.principal!.userId, 'device:updated', { device: dto });
    return { device: dto };
  });

  app.delete('/api/devices/:id', { preHandler: requireAuth }, async (req, reply) => {
    const d = await ownedDevice(req.principal!.userId, (req.params as { id: string }).id);
    if (!d) return reply.code(404).send({ error: 'NOT_FOUND' });
    await db().query('DELETE FROM devices WHERE id = $1', [d.id]);
    invalidateDeviceOwner(d.id);
    emitToDevice(d.id, 'device:revoked', { deviceId: d.id });
    setTimeout(() => disconnectDevice(d.id), 250);
    emitToUser(req.principal!.userId, 'device:removed', { deviceId: d.id });
    if (d.id === req.principal!.deviceId) reply.clearCookie(DEVICE_COOKIE, { path: '/' });
    return { ok: true };
  });

  app.put('/api/devices/:id/push-subscription', { preHandler: requireAuth }, async (req, reply) => {
    const id = (req.params as { id: string }).id;
    if (id !== req.principal!.deviceId) return reply.code(403).send({ error: 'ONLY_SELF' });
    const sub = (req.body ?? {}) as { endpoint?: string; keys?: { p256dh?: string; auth?: string } };
    if (sub && sub.endpoint && !/^https:\/\//.test(sub.endpoint)) return reply.code(400).send({ error: 'INVALID_SUBSCRIPTION' });
    await db().query('UPDATE devices SET push_subscription_json = $1 WHERE id = $2', [sub?.endpoint ? JSON.stringify(sub) : null, id]);
    return { ok: true };
  });
}
