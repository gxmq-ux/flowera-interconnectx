import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { config } from './config';
import { db } from './db';
import { kv } from './store';

export const SESSION_COOKIE = 'fx_session';
export const DEVICE_COOKIE = 'fx_device';

export const randomToken = (bytes = 32) => randomBytes(bytes).toString('base64url');
export const sha256Hex = (s: string) => createHash('sha256').update(s).digest('hex');
export const hmacHex = (s: string) => createHmac('sha256', config.serverSecret).update(s).digest('hex');

export function safeEqualHex(a: string, b: string) {
  const ab = Buffer.from(a, 'hex');
  const bb = Buffer.from(b, 'hex');
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

// ---- At-rest encryption for OAuth tokens (AES-256-GCM, server key) ----
const tokenKey = createHash('sha256').update(config.tokenEncKey).digest();
export function encryptAtRest(plain: string | null | undefined): string | null {
  if (!plain) return null;
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', tokenKey, iv);
  const ct = Buffer.concat([c.update(plain, 'utf8'), c.final()]);
  return [iv.toString('base64'), c.getAuthTag().toString('base64'), ct.toString('base64')].join('.');
}
export function decryptAtRest(blob: string): string {
  const [iv, tag, ct] = blob.split('.').map((p) => Buffer.from(p, 'base64'));
  const d = createDecipheriv('aes-256-gcm', tokenKey, iv);
  d.setAuthTag(tag);
  return Buffer.concat([d.update(ct), d.final()]).toString('utf8');
}

// ---- Cookies ----
export function cookieSecure(req: FastifyRequest) {
  if (req.protocol === 'https' || config.isProd) return true;
  // Chromium, Firefox and Safari treat http://localhost as a secure context for Secure cookies.
  const h = req.hostname.split(':')[0];
  return h === 'localhost' || h === '127.0.0.1';
}

export function setAuthCookie(req: FastifyRequest, reply: FastifyReply, name: string, token: string, maxAgeSec: number) {
  reply.setCookie(name, token, {
    httpOnly: true,
    secure: cookieSecure(req),
    sameSite: 'lax',
    path: '/',
    maxAge: maxAgeSec,
  });
}

// ---- Rate limiting (fixed window counters in the ephemeral store) ----
export async function rateLimit(key: string, max: number, windowSec: number): Promise<{ ok: boolean; retryAfter: number }> {
  const n = await kv().incr(`rl:${key}`, windowSec);
  if (n > max) return { ok: false, retryAfter: Math.max(1, await kv().ttl(`rl:${key}`)) };
  return { ok: true, retryAfter: 0 };
}
export async function peekRate(key: string, max: number) {
  const v = await kv().get(`rl:${key}`);
  return { blocked: Number(v ?? 0) >= max, retryAfter: Math.max(1, await kv().ttl(`rl:${key}`)) };
}
export async function clearRate(key: string) {
  await kv().del(`rl:${key}`);
}

// ---- Principals ----
export interface Principal {
  userId: string;
  sessionId: string | null;
  /** Present when the request carries a valid device credential (browser registered as device or paired device). */
  deviceId: string | null;
}

declare module 'fastify' {
  interface FastifyRequest {
    principal?: Principal;
  }
}

export async function resolveSession(token: string | undefined) {
  if (!token) return null;
  const { rows } = await db().query<{ id: string; user_id: string }>(
    'SELECT id, user_id FROM sessions WHERE token_hash = $1 AND expires_at > now()',
    [sha256Hex(token)],
  );
  return rows[0] ?? null;
}

export async function resolveDevice(token: string | undefined) {
  if (!token) return null;
  const { rows } = await db().query<{ id: string; user_id: string }>(
    'SELECT id, user_id FROM devices WHERE device_secret_hash = $1',
    [sha256Hex(token)],
  );
  return rows[0] ?? null;
}

/** Resolve either a user session cookie or a device credential (cookie or Bearer header for the agent). */
export async function resolvePrincipal(cookies: Record<string, string | undefined>, authHeader?: string): Promise<Principal | null> {
  const session = await resolveSession(cookies[SESSION_COOKIE]);
  const bearer = authHeader?.startsWith('Device ') ? authHeader.slice(7) : undefined;
  const device = await resolveDevice(bearer ?? cookies[DEVICE_COOKIE]);
  if (session && device && device.user_id !== session.user_id) {
    // Stale device cookie from another account: ignore the device, keep the session.
    return { userId: session.user_id, sessionId: session.id, deviceId: null };
  }
  if (session) return { userId: session.user_id, sessionId: session.id, deviceId: device?.id ?? null };
  if (device) return { userId: device.user_id, sessionId: null, deviceId: device.id };
  return null;
}

export async function requireAuth(req: FastifyRequest, reply: FastifyReply) {
  const p = await resolvePrincipal(req.cookies, req.headers.authorization);
  if (!p) return reply.code(401).send({ error: 'UNAUTHENTICATED' });
  req.principal = p;
}

export async function requireSession(req: FastifyRequest, reply: FastifyReply) {
  const p = await resolvePrincipal(req.cookies, req.headers.authorization);
  if (!p?.sessionId) return reply.code(401).send({ error: 'SESSION_REQUIRED' });
  req.principal = p;
}

/** CSRF defence for cookie-authenticated mutations: Origin must match one of our origins. */
export function originAllowed(origin: string | undefined, host: string | undefined) {
  if (!origin) return true; // non-browser clients (agent) send no Origin; they authenticate via Bearer.
  try {
    const o = new URL(origin);
    if (o.host === host) return true;
    if (origin === config.devWebOrigin) return true;
    if (origin === new URL(config.appUrl).origin) return true;
  } catch {
    return false;
  }
  return false;
}

export function clientIp(req: FastifyRequest) {
  return req.ip;
}
