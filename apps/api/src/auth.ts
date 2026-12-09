import { hash as argonHash, verify as argonVerify } from '@node-rs/argon2';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { PlanTier, UserDTO } from '@flowera/shared';
import { config } from './config';
import { db } from './db';
import { sendMail } from './mail';
import {
  clearRate, clientIp, DEVICE_COOKIE, peekRate, randomToken, rateLimit, requireAuth, requireSession,
  SESSION_COOKIE, setAuthCookie, sha256Hex,
} from './security';

const ARGON_OPTS = { memoryCost: 19456, timeCost: 2, parallelism: 1 } as const; // OWASP Argon2id baseline
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const PLANS: PlanTier[] = ['FREE', 'PRO', 'MESH'];
let dummyHash: string | null = null;

export interface UserRow {
  id: string;
  email: string;
  password_hash: string | null;
  display_name: string;
  plan_tier: PlanTier;
  requested_plan: PlanTier | null;
  created_at: Date | string;
}

export const toUserDTO = (u: UserRow): UserDTO => ({
  id: u.id,
  email: u.email,
  displayName: u.display_name,
  planTier: u.plan_tier,
  requestedPlan: u.requested_plan,
  createdAt: new Date(u.created_at).toISOString(),
});

export function normalizePlan(p: unknown): PlanTier | null {
  const up = typeof p === 'string' ? p.toUpperCase() : '';
  if (up === 'CORE') return 'FREE';
  if (up === 'TEAM') return 'MESH';
  return PLANS.includes(up as PlanTier) ? (up as PlanTier) : null;
}

export function passwordProblem(pw: unknown): string | null {
  if (typeof pw !== 'string') return 'Password is required.';
  if (pw.length < 10) return 'Use at least 10 characters.';
  if (pw.length > 256) return 'Password is too long.';
  const classes = [/[a-z]/, /[A-Z]/, /\d/, /[^A-Za-z0-9]/].filter((r) => r.test(pw)).length;
  if (classes < 3) return 'Mix at least three of: lowercase, uppercase, numbers, symbols.';
  return null;
}

export async function createSession(req: FastifyRequest, reply: FastifyReply, userId: string) {
  const token = randomToken(32);
  const ttlSec = config.sessionTtlDays * 86400;
  await db().query(
    `INSERT INTO sessions (user_id, token_hash, user_agent, ip_address, expires_at)
     VALUES ($1, $2, $3, $4, now() + ($5 || ' seconds')::interval)`,
    [userId, sha256Hex(token), String(req.headers['user-agent'] ?? '').slice(0, 400), clientIp(req), String(ttlSec)],
  );
  setAuthCookie(req, reply, SESSION_COOKIE, token, ttlSec);
}

export async function authRoutes(app: FastifyInstance) {
  dummyHash = await argonHash('timing-equaliser-not-a-real-password', ARGON_OPTS);

  app.post('/api/auth/register', async (req, reply) => {
    const { email, password, displayName, plan } = (req.body ?? {}) as Record<string, unknown>;
    const ip = clientIp(req);
    const rl = await rateLimit(`register:${ip}`, 10, 3600);
    if (!rl.ok) return reply.code(429).header('Retry-After', rl.retryAfter).send({ error: 'RATE_LIMITED', retryAfter: rl.retryAfter });

    const em = typeof email === 'string' ? email.trim().toLowerCase() : '';
    if (!EMAIL_RE.test(em) || em.length > 254) return reply.code(400).send({ error: 'INVALID_EMAIL', message: 'Enter a valid email address.' });
    const pwErr = passwordProblem(password);
    if (pwErr) return reply.code(400).send({ error: 'WEAK_PASSWORD', message: pwErr });
    const name = (typeof displayName === 'string' && displayName.trim()) || em.split('@')[0];

    const existing = await db().query('SELECT 1 FROM users WHERE email = $1', [em]);
    if (existing.rows.length) return reply.code(409).send({ error: 'EMAIL_TAKEN', message: 'An account with this email already exists. Sign in instead.' });

    const passwordHash = await argonHash(password as string, ARGON_OPTS);
    const requested = normalizePlan(plan);
    try {
      const { rows } = await db().query<UserRow>(
        `INSERT INTO users (email, password_hash, display_name, requested_plan) VALUES ($1, $2, $3, $4) RETURNING *`,
        [em, passwordHash, name.slice(0, 80), requested && requested !== 'FREE' ? requested : null],
      );
      await createSession(req, reply, rows[0].id);
      return reply.code(201).send({ user: toUserDTO(rows[0]) });
    } catch (e: unknown) {
      if ((e as { code?: string }).code === '23505') return reply.code(409).send({ error: 'EMAIL_TAKEN', message: 'An account with this email already exists.' });
      throw e;
    }
  });

  app.post('/api/auth/login', async (req, reply) => {
    const { email, password, plan } = (req.body ?? {}) as Record<string, unknown>;
    const em = typeof email === 'string' ? email.trim().toLowerCase() : '';
    const ip = clientIp(req);
    const ipKey = `loginfail:ip:${ip}`;
    const acctKey = `loginfail:acct:${sha256Hex(em)}`;
    for (const k of [ipKey, acctKey]) {
      const p = await peekRate(k, 5);
      if (p.blocked) {
        return reply.code(429).header('Retry-After', p.retryAfter).send({
          error: 'RATE_LIMITED',
          message: `Too many failed attempts. Try again in ${Math.ceil(p.retryAfter / 60)} min.`,
          retryAfter: p.retryAfter,
        });
      }
    }
    const { rows } = await db().query<UserRow>('SELECT * FROM users WHERE email = $1', [em]);
    const user = rows[0];
    // Always run one Argon2 verification so response timing does not reveal whether the account exists.
    const ok = await argonVerify(user?.password_hash ?? dummyHash!, typeof password === 'string' ? password : '').catch(() => false);
    if (!user || !user.password_hash || !ok) {
      await rateLimit(ipKey, 5, 900);
      await rateLimit(acctKey, 5, 900);
      const oauthOnly = user && !user.password_hash;
      return reply.code(401).send({
        error: 'INVALID_CREDENTIALS',
        message: oauthOnly ? 'This account uses social sign-in. Use the provider button, or reset your password to add one.' : 'Email or password is incorrect.',
      });
    }
    await clearRate(acctKey);
    const requested = normalizePlan(plan);
    if (requested && requested !== 'FREE' && requested !== user.plan_tier) {
      await db().query('UPDATE users SET requested_plan = $1, updated_at = now() WHERE id = $2', [requested, user.id]);
      user.requested_plan = requested;
    }
    await createSession(req, reply, user.id);
    return { user: toUserDTO(user) };
  });

  app.post('/api/auth/logout', { preHandler: requireSession }, async (req, reply) => {
    await db().query('DELETE FROM sessions WHERE id = $1', [req.principal!.sessionId]);
    reply.clearCookie(SESSION_COOKIE, { path: '/' });
    // The device credential stays: this browser remains a paired device of the account unless it is unpaired.
    return { ok: true };
  });

  app.get('/api/auth/me', { preHandler: requireAuth }, async (req) => {
    const { rows } = await db().query<UserRow>('SELECT * FROM users WHERE id = $1', [req.principal!.userId]);
    return {
      user: toUserDTO(rows[0]),
      auth: { viaSession: !!req.principal!.sessionId, deviceId: req.principal!.deviceId },
    };
  });

  app.patch('/api/auth/me', { preHandler: requireSession }, async (req, reply) => {
    const { displayName, requestedPlan } = (req.body ?? {}) as Record<string, unknown>;
    if (displayName !== undefined) {
      if (typeof displayName !== 'string' || !displayName.trim()) return reply.code(400).send({ error: 'INVALID_NAME' });
      await db().query('UPDATE users SET display_name = $1, updated_at = now() WHERE id = $2', [displayName.trim().slice(0, 80), req.principal!.userId]);
    }
    if (requestedPlan !== undefined) {
      const p = requestedPlan === null ? null : normalizePlan(requestedPlan);
      await db().query('UPDATE users SET requested_plan = $1, updated_at = now() WHERE id = $2', [p, req.principal!.userId]);
    }
    const { rows } = await db().query<UserRow>('SELECT * FROM users WHERE id = $1', [req.principal!.userId]);
    return { user: toUserDTO(rows[0]) };
  });

  app.post('/api/auth/password/forgot', async (req, reply) => {
    const { email } = (req.body ?? {}) as Record<string, unknown>;
    const em = typeof email === 'string' ? email.trim().toLowerCase() : '';
    const rl = await rateLimit(`forgot:${clientIp(req)}`, 5, 900);
    if (!rl.ok) return reply.code(429).send({ error: 'RATE_LIMITED', retryAfter: rl.retryAfter });
    const { rows } = await db().query<UserRow>('SELECT * FROM users WHERE email = $1', [em]);
    if (rows[0]) {
      const token = randomToken(32);
      await db().query(
        `INSERT INTO password_resets (token_hash, user_id, expires_at) VALUES ($1, $2, now() + interval '30 minutes')`,
        [sha256Hex(token), rows[0].id],
      );
      const link = `${config.appUrl}/auth/reset?token=${token}`;
      await sendMail(em, 'Reset your FlowEra password', `Reset your password within 30 minutes:\n\n${link}\n\nIf you did not request this, ignore this email.`);
    }
    // Identical response whether or not the account exists.
    return { ok: true };
  });

  app.post('/api/auth/password/reset', async (req, reply) => {
    const { token, password } = (req.body ?? {}) as Record<string, unknown>;
    const pwErr = passwordProblem(password);
    if (pwErr) return reply.code(400).send({ error: 'WEAK_PASSWORD', message: pwErr });
    if (typeof token !== 'string') return reply.code(400).send({ error: 'INVALID_TOKEN' });
    const { rows } = await db().query<{ user_id: string }>(
      `UPDATE password_resets SET used_at = now()
       WHERE token_hash = $1 AND used_at IS NULL AND expires_at > now() RETURNING user_id`,
      [sha256Hex(token)],
    );
    if (!rows[0]) return reply.code(400).send({ error: 'INVALID_TOKEN', message: 'This reset link is invalid or has expired.' });
    const h = await argonHash(password as string, ARGON_OPTS);
    await db().query('UPDATE users SET password_hash = $1, updated_at = now() WHERE id = $2', [h, rows[0].user_id]);
    await db().query('DELETE FROM sessions WHERE user_id = $1', [rows[0].user_id]);
    await createSession(req, reply, rows[0].user_id);
    return { ok: true };
  });

  app.get('/api/auth/sessions', { preHandler: requireSession }, async (req) => {
    const { rows } = await db().query(
      'SELECT id, user_agent, ip_address, created_at, expires_at FROM sessions WHERE user_id = $1 ORDER BY created_at DESC',
      [req.principal!.userId],
    );
    return { sessions: rows.map((r) => ({ ...r, current: r.id === req.principal!.sessionId })) };
  });

  void DEVICE_COOKIE;
}
