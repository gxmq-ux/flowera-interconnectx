import { randomInt } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { PAIRING_TTL_SECONDS, publicKeyFingerprint, type PairingStatus } from '@flowera/shared';
import { emitToUser } from './bus';
import { config } from './config';
import { db } from './db';
import { deviceLimitReached, insertDevice, issueDeviceCookie, parseDeviceInput, toDeviceDTO } from './devices';
import { clientIp, hmacHex, randomToken, rateLimit, requireAuth, sha256Hex } from './security';
import { kv } from './store';

interface SessionKeys { tokenHash: string; code: string; userId: string }

function pairingEvent(userId: string, pairingId: string, status: PairingStatus, extra: Record<string, unknown> = {}) {
  emitToUser(userId, 'pairing:status', { pairingId, status, ...extra });
}

async function allocateCode(pairingId: string): Promise<string> {
  for (let i = 0; i < 20; i++) {
    const code = String(randomInt(0, 100_000_000)).padStart(8, '0');
    if (await kv().setNx(`pair:code:${code}`, pairingId, PAIRING_TTL_SECONDS)) return code;
  }
  throw new Error('Could not allocate a unique pairing code');
}

async function revokePairing(pairingId: string) {
  const raw = await kv().getDel(`pair:sess:${pairingId}`);
  if (raw) {
    const s = JSON.parse(raw) as SessionKeys;
    await kv().del(`pair:token:${s.tokenHash}`);
    await kv().del(`pair:code:${s.code}`);
  }
  await db().query(`UPDATE pairing_sessions SET status = 'REVOKED' WHERE id = $1 AND status = 'PENDING'`, [pairingId]);
}

export async function pairingRoutes(app: FastifyInstance) {
  /** Create a pairing session: QR token + 8-digit code, both bound to the same session, 5-minute TTL. */
  app.post('/api/pairing/create', { preHandler: requireAuth }, async (req, reply) => {
    const userId = req.principal!.userId;
    const rl = await rateLimit(`paircreate:${userId}`, 30, 600);
    if (!rl.ok) return reply.code(429).send({ error: 'RATE_LIMITED', retryAfter: rl.retryAfter });
    const lim = await deviceLimitReached(userId);
    if (lim.reached) return reply.code(402).send({ error: 'DEVICE_LIMIT', message: `The ${lim.plan} plan allows ${lim.max} devices. Unpair one or upgrade to Pro.` });

    const { replaces } = (req.body ?? {}) as { replaces?: string };
    if (typeof replaces === 'string' && /^[0-9a-f-]{36}$/i.test(replaces)) {
      const own = await db().query('SELECT 1 FROM pairing_sessions WHERE id = $1 AND user_id = $2', [replaces, userId]);
      if (own.rows.length) {
        await revokePairing(replaces);
        pairingEvent(userId, replaces, 'REVOKED');
      }
    }

    const token = randomToken(32);
    const tokenHash = sha256Hex(token);
    const placeholder = await db().query<{ id: string; expires_at: Date }>(
      `INSERT INTO pairing_sessions (user_id, token_hash, code_8digit, expires_at)
       VALUES ($1, $2, '', now() + ($3 || ' seconds')::interval) RETURNING id, expires_at`,
      [userId, tokenHash, String(PAIRING_TTL_SECONDS)],
    );
    const pairingId = placeholder.rows[0].id;
    const code = await allocateCode(pairingId);
    // Only an HMAC of the code is persisted; the plaintext lives in the TTL store.
    await db().query('UPDATE pairing_sessions SET code_8digit = $1 WHERE id = $2', [hmacHex(code), pairingId]);
    await kv().set(`pair:token:${tokenHash}`, pairingId, PAIRING_TTL_SECONDS);
    await kv().set(`pair:sess:${pairingId}`, JSON.stringify({ tokenHash, code, userId } satisfies SessionKeys), PAIRING_TTL_SECONDS);

    const origin = (req.headers.origin && /^https?:\/\//.test(req.headers.origin) ? req.headers.origin : config.appUrl).replace(/\/$/, '');
    return {
      pairingId,
      status: 'AWAITING_PEER' as PairingStatus,
      qrUrl: `${origin}/pair?token=${token}`,
      code: `${code.slice(0, 4)}-${code.slice(4)}`,
      expiresAt: new Date(placeholder.rows[0].expires_at).toISOString(),
      ttlSeconds: PAIRING_TTL_SECONDS,
    };
  });

  app.post('/api/pairing/:id/revoke', { preHandler: requireAuth }, async (req, reply) => {
    const id = (req.params as { id: string }).id;
    const own = await db().query('SELECT 1 FROM pairing_sessions WHERE id = $1 AND user_id = $2', [id, req.principal!.userId]);
    if (!own.rows.length) return reply.code(404).send({ error: 'NOT_FOUND' });
    await revokePairing(id);
    pairingEvent(req.principal!.userId, id, 'REVOKED');
    return { ok: true };
  });

  /** Lightweight pre-check for the /pair page: is this token still valid? Does not consume it. */
  app.get('/api/pairing/inspect', async (req, reply) => {
    const { token } = req.query as { token?: string };
    const rl = await rateLimit(`pairinspect:${clientIp(req)}`, 30, 600);
    if (!rl.ok) return reply.code(429).send({ error: 'RATE_LIMITED', retryAfter: rl.retryAfter });
    if (!token) return reply.code(400).send({ error: 'MISSING_TOKEN' });
    const pairingId = await kv().get(`pair:token:${sha256Hex(token)}`);
    if (!pairingId) return reply.code(410).send({ error: 'EXPIRED', message: 'This pairing code has expired or was already used.' });
    const { rows } = await db().query<{ display_name: string }>(
      'SELECT u.display_name FROM pairing_sessions p JOIN users u ON u.id = p.user_id WHERE p.id = $1',
      [pairingId],
    );
    return { valid: true, accountName: rows[0]?.display_name ?? null, expiresIn: await kv().ttl(`pair:token:${sha256Hex(token)}`) };
  });

  /** Consume a QR token or 8-digit code from the new device and bind its public key. */
  app.post('/api/pairing/complete', async (req, reply) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const ip = clientIp(req);
    let pairingId: string | null = null;

    if (typeof body.token === 'string' && body.token) {
      const rl = await rateLimit(`pairtoken:${ip}`, 20, 600);
      if (!rl.ok) return reply.code(429).send({ error: 'RATE_LIMITED', retryAfter: rl.retryAfter });
      pairingId = await kv().get(`pair:token:${sha256Hex(body.token)}`);
    } else if (typeof body.code === 'string') {
      const rl = await rateLimit(`paircode:${ip}`, 5, 600); // max 5 guesses / IP / 10 min
      if (!rl.ok) return reply.code(429).send({ error: 'RATE_LIMITED', message: `Too many attempts. Try again in ${Math.ceil(rl.retryAfter / 60)} min.`, retryAfter: rl.retryAfter });
      const code = body.code.replace(/\D/g, '');
      if (code.length !== 8) return reply.code(400).send({ error: 'INVALID_CODE', message: 'Enter all 8 digits.' });
      pairingId = await kv().get(`pair:code:${code}`);
    } else {
      return reply.code(400).send({ error: 'MISSING_CREDENTIAL' });
    }
    if (!pairingId) return reply.code(410).send({ error: 'EXPIRED', message: 'That code is invalid, expired or already used.' });

    const parsed = await parseDeviceInput(body);
    if (!parsed.ok) return reply.code(400).send({ error: 'INVALID_DEVICE', message: parsed.error });

    // Atomically consume: the store entry is deleted and the DB row transitions exactly once.
    const sessRaw = await kv().getDel(`pair:sess:${pairingId}`);
    if (!sessRaw) return reply.code(410).send({ error: 'EXPIRED', message: 'That code was just used or expired.' });
    const sess = JSON.parse(sessRaw) as SessionKeys;
    await kv().del(`pair:token:${sess.tokenHash}`);
    await kv().del(`pair:code:${sess.code}`);
    const claimed = await db().query<{ user_id: string }>(
      `UPDATE pairing_sessions SET status = 'COMPLETED' WHERE id = $1 AND status = 'PENDING' AND expires_at > now() RETURNING user_id`,
      [pairingId],
    );
    if (!claimed.rows[0]) return reply.code(410).send({ error: 'EXPIRED', message: 'This pairing session is no longer active.' });
    const userId = claimed.rows[0].user_id;

    const fingerprint = await publicKeyFingerprint(parsed.value.publicKeyJwk);
    pairingEvent(userId, pairingId, 'KEY_EXCHANGE_VERIFIED', { fingerprint });

    const lim = await deviceLimitReached(userId);
    if (lim.reached) {
      pairingEvent(userId, pairingId, 'REVOKED');
      return reply.code(402).send({ error: 'DEVICE_LIMIT', message: `This account's ${lim.plan} plan allows ${lim.max} devices.` });
    }
    const { device, deviceToken } = await insertDevice(userId, parsed.value);
    await db().query('UPDATE pairing_sessions SET consumed_by_device_id = $1 WHERE id = $2', [device.id, pairingId]);
    const dto = toDeviceDTO(device);
    emitToUser(userId, 'device:paired', { device: dto, via: 'pairing', pairingId });
    pairingEvent(userId, pairingId, 'PAIRED_ACTIVE', { deviceId: device.id, fingerprint });

    if (parsed.value.clientMode === 'COMPANION_AGENT') {
      return reply.code(201).send({ device: dto, deviceToken, fingerprint }); // agent stores it in its keystore file
    }
    issueDeviceCookie(req, reply, deviceToken); // browsers get an HttpOnly cookie, never a readable token
    return reply.code(201).send({ device: dto, fingerprint });
  });

  // ---- Reverse direction: a new device shows a QR, an already-paired device scans and approves ----
  app.post('/api/pairing/request', async (req, reply) => {
    const rl = await rateLimit(`pairrequest:${clientIp(req)}`, 10, 600);
    if (!rl.ok) return reply.code(429).send({ error: 'RATE_LIMITED', retryAfter: rl.retryAfter });
    const parsed = await parseDeviceInput((req.body ?? {}) as Record<string, unknown>);
    if (!parsed.ok) return reply.code(400).send({ error: 'INVALID_DEVICE', message: parsed.error });
    const requestToken = randomToken(32);
    const claimSecret = randomToken(32);
    await kv().set(
      `pair:req:${sha256Hex(requestToken)}`,
      JSON.stringify({ device: parsed.value, claimHash: sha256Hex(claimSecret) }),
      PAIRING_TTL_SECONDS,
    );
    const origin = (req.headers.origin ?? config.appUrl).replace(/\/$/, '');
    return {
      requestToken,
      claimSecret,
      qrUrl: `${origin}/pair/approve?req=${requestToken}`,
      fingerprint: await publicKeyFingerprint(parsed.value.publicKeyJwk),
      ttlSeconds: PAIRING_TTL_SECONDS,
    };
  });

  app.post('/api/pairing/approve', { preHandler: requireAuth }, async (req, reply) => {
    const { requestToken } = (req.body ?? {}) as { requestToken?: string };
    if (typeof requestToken !== 'string') return reply.code(400).send({ error: 'MISSING_TOKEN' });
    const raw = await kv().getDel(`pair:req:${sha256Hex(requestToken)}`);
    if (!raw) return reply.code(410).send({ error: 'EXPIRED', message: 'This join request expired or was already approved.' });
    const r = JSON.parse(raw) as { device: Parameters<typeof insertDevice>[1]; claimHash: string };
    const userId = req.principal!.userId;
    const lim = await deviceLimitReached(userId);
    if (lim.reached) return reply.code(402).send({ error: 'DEVICE_LIMIT', message: `The ${lim.plan} plan allows ${lim.max} devices.` });
    const { device, deviceToken } = await insertDevice(userId, r.device);
    await kv().set(`pair:claim:${r.claimHash}`, JSON.stringify({ deviceToken, deviceId: device.id, clientMode: r.device.clientMode }), PAIRING_TTL_SECONDS);
    const dto = toDeviceDTO(device);
    emitToUser(userId, 'device:paired', { device: dto, via: 'approve' });
    return { device: dto, fingerprint: await publicKeyFingerprint(r.device.publicKeyJwk) };
  });

  app.post('/api/pairing/request/claim', async (req, reply) => {
    const { claimSecret } = (req.body ?? {}) as { claimSecret?: string };
    if (typeof claimSecret !== 'string') return reply.code(400).send({ error: 'MISSING_SECRET' });
    const raw = await kv().getDel(`pair:claim:${sha256Hex(claimSecret)}`);
    if (!raw) return { status: 'PENDING' };
    const c = JSON.parse(raw) as { deviceToken: string; deviceId: string; clientMode: string };
    if (c.clientMode === 'COMPANION_AGENT') return { status: 'APPROVED', deviceId: c.deviceId, deviceToken: c.deviceToken };
    issueDeviceCookie(req, reply, c.deviceToken);
    return { status: 'APPROVED', deviceId: c.deviceId };
  });
}
