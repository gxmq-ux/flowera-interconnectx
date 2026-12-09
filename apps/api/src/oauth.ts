import { createHash } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { decodeJwt, importPKCS8, SignJWT } from 'jose';
import { createSession, normalizePlan, type UserRow } from './auth';
import { config } from './config';
import { db } from './db';
import { encryptAtRest, randomToken, resolveSession, SESSION_COOKIE, sha256Hex } from './security';
import { kv } from './store';

type ProviderId = 'google' | 'github' | 'microsoft' | 'apple';
const PROVIDER_ENUM: Record<ProviderId, string> = { google: 'GOOGLE', github: 'GITHUB', microsoft: 'MICROSOFT', apple: 'APPLE' };

interface Profile {
  sub: string;
  email: string | null;
  emailVerified: boolean;
  name: string | null;
}

interface Provider {
  configured: () => boolean;
  authorizeUrl: () => string;
  tokenUrl: () => string;
  scope: string;
  extraAuthParams?: Record<string, string>;
  clientId: () => string;
  clientSecret: () => Promise<string>;
  profile: (tokens: TokenResponse, extra: Record<string, string>) => Promise<Profile>;
}

interface TokenResponse {
  access_token?: string;
  refresh_token?: string;
  id_token?: string;
  error?: string;
  error_description?: string;
}

const ms = config.oauth.microsoft;
const providers: Record<ProviderId, Provider> = {
  google: {
    configured: () => !!(config.oauth.google.clientId && config.oauth.google.clientSecret),
    authorizeUrl: () => 'https://accounts.google.com/o/oauth2/v2/auth',
    tokenUrl: () => 'https://oauth2.googleapis.com/token',
    scope: 'openid email profile',
    extraAuthParams: { prompt: 'select_account' },
    clientId: () => config.oauth.google.clientId,
    clientSecret: async () => config.oauth.google.clientSecret,
    async profile(t) {
      const r = await fetch('https://openidconnect.googleapis.com/v1/userinfo', { headers: { Authorization: `Bearer ${t.access_token}` } });
      const u = (await r.json()) as { sub: string; email?: string; email_verified?: boolean; name?: string };
      return { sub: u.sub, email: u.email ?? null, emailVerified: !!u.email_verified, name: u.name ?? null };
    },
  },
  github: {
    configured: () => !!(config.oauth.github.clientId && config.oauth.github.clientSecret),
    authorizeUrl: () => 'https://github.com/login/oauth/authorize',
    tokenUrl: () => 'https://github.com/login/oauth/access_token',
    scope: 'read:user user:email',
    clientId: () => config.oauth.github.clientId,
    clientSecret: async () => config.oauth.github.clientSecret,
    async profile(t) {
      const h = { Authorization: `Bearer ${t.access_token}`, 'User-Agent': 'FlowEra-InterConnectX', Accept: 'application/vnd.github+json' };
      const u = (await (await fetch('https://api.github.com/user', { headers: h })).json()) as { id: number; name?: string; login: string };
      const emails = (await (await fetch('https://api.github.com/user/emails', { headers: h })).json()) as Array<{ email: string; primary: boolean; verified: boolean }>;
      const primary = Array.isArray(emails) ? emails.find((e) => e.primary && e.verified) ?? emails.find((e) => e.verified) : undefined;
      return { sub: String(u.id), email: primary?.email ?? null, emailVerified: !!primary?.verified, name: u.name ?? u.login };
    },
  },
  microsoft: {
    configured: () => !!(ms.clientId && ms.clientSecret),
    authorizeUrl: () => `https://login.microsoftonline.com/${ms.tenant}/oauth2/v2.0/authorize`,
    tokenUrl: () => `https://login.microsoftonline.com/${ms.tenant}/oauth2/v2.0/token`,
    scope: 'openid email profile offline_access User.Read',
    clientId: () => ms.clientId,
    clientSecret: async () => ms.clientSecret,
    async profile(t) {
      // id_token received directly from the token endpoint over TLS (OIDC Core 3.1.3.7).
      const c = decodeJwt(t.id_token ?? '') as { oid?: string; sub?: string; email?: string; preferred_username?: string; name?: string };
      const email = c.email ?? (c.preferred_username?.includes('@') ? c.preferred_username : undefined);
      return { sub: c.oid ?? c.sub ?? '', email: email ?? null, emailVerified: !!c.email, name: c.name ?? null };
    },
  },
  apple: {
    configured: () => !!(config.oauth.apple.clientId && config.oauth.apple.teamId && config.oauth.apple.keyId && config.oauth.apple.privateKey),
    authorizeUrl: () => 'https://appleid.apple.com/auth/authorize',
    tokenUrl: () => 'https://appleid.apple.com/auth/token',
    scope: 'name email',
    extraAuthParams: { response_mode: 'form_post' },
    clientId: () => config.oauth.apple.clientId,
    async clientSecret() {
      const a = config.oauth.apple;
      const key = await importPKCS8(a.privateKey, 'ES256');
      return new SignJWT({})
        .setProtectedHeader({ alg: 'ES256', kid: a.keyId })
        .setIssuer(a.teamId)
        .setSubject(a.clientId)
        .setAudience('https://appleid.apple.com')
        .setIssuedAt()
        .setExpirationTime('5m')
        .sign(key);
    },
    async profile(t, extra) {
      const c = decodeJwt(t.id_token ?? '') as { sub: string; email?: string; email_verified?: boolean | string };
      let name: string | null = null;
      try {
        const u = extra.user ? (JSON.parse(extra.user) as { name?: { firstName?: string; lastName?: string } }) : null;
        name = [u?.name?.firstName, u?.name?.lastName].filter(Boolean).join(' ') || null;
      } catch { /* Apple only sends `user` on first consent */ }
      return { sub: c.sub, email: c.email ?? null, emailVerified: c.email_verified === true || c.email_verified === 'true', name };
    },
  },
};

const redirectUri = (p: ProviderId) => `${config.appUrl}/api/auth/oauth/${p}/callback`;
const b64url = (buf: Buffer) => buf.toString('base64url');

export function oauthStatus() {
  return Object.fromEntries((Object.keys(providers) as ProviderId[]).map((p) => [p, providers[p].configured()]));
}

export async function oauthRoutes(app: FastifyInstance) {
  app.addContentTypeParser('application/x-www-form-urlencoded', { parseAs: 'string' }, (_req, body, done) => {
    done(null, Object.fromEntries(new URLSearchParams(body as string)));
  });

  app.get('/api/auth/providers', async () => ({ providers: oauthStatus() }));

  app.get('/api/auth/oauth/:provider', async (req, reply) => {
    const id = (req.params as { provider: string }).provider as ProviderId;
    const p = providers[id];
    if (!p) return reply.code(404).send({ error: 'UNKNOWN_PROVIDER' });
    if (!p.configured()) return reply.redirect(`/auth?error=${encodeURIComponent(`${id} sign-in is not configured on this server`)}`);
    const state = randomToken(24);
    const verifier = randomToken(48);
    const challenge = b64url(createHash('sha256').update(verifier).digest());
    const plan = normalizePlan((req.query as Record<string, string>).plan);
    await kv().set(`oauth:state:${state}`, JSON.stringify({ id, verifier, plan }), 600);
    // Browser binding for GET callbacks (Lax cookie is sent on top-level navigation).
    reply.setCookie('fx_oauth', sha256Hex(state), { httpOnly: true, sameSite: 'lax', path: '/api/auth', maxAge: 600, secure: req.protocol === 'https' });
    const params = new URLSearchParams({
      client_id: p.clientId(),
      redirect_uri: redirectUri(id),
      response_type: 'code',
      scope: p.scope,
      state,
      ...(id === 'apple' ? {} : { code_challenge: challenge, code_challenge_method: 'S256' }),
      ...(p.extraAuthParams ?? {}),
    });
    return reply.redirect(`${p.authorizeUrl()}?${params}`);
  });

  const callback = async (req: FastifyRequest, reply: FastifyReply) => {
    const id = (req.params as { provider: string }).provider as ProviderId;
    const p = providers[id];
    if (!p) return reply.code(404).send({ error: 'UNKNOWN_PROVIDER' });
    const input = { ...(req.query as Record<string, string>), ...((req.body as Record<string, string>) ?? {}) };
    const fail = (msg: string) => reply.redirect(`/auth?error=${encodeURIComponent(msg)}`);
    if (input.error) return fail(`${id}: ${input.error_description ?? input.error}`);
    const raw = input.state ? await kv().getDel(`oauth:state:${input.state}`) : null;
    if (!raw) return fail('Sign-in session expired. Please try again.');
    const st = JSON.parse(raw) as { id: ProviderId; verifier: string; plan: string | null };
    if (st.id !== id) return fail('Provider mismatch.');
    if (req.method === 'GET' && req.cookies.fx_oauth !== sha256Hex(input.state)) return fail('Sign-in was started in a different browser.');
    if (!input.code) return fail('Missing authorization code.');

    const body = new URLSearchParams({
      grant_type: 'authorization_code',
      code: input.code,
      redirect_uri: redirectUri(id),
      client_id: p.clientId(),
      client_secret: await p.clientSecret(),
      ...(id === 'apple' ? {} : { code_verifier: st.verifier }),
    });
    const tr = await fetch(p.tokenUrl(), { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' }, body });
    const tokens = (await tr.json()) as TokenResponse;
    if (!tr.ok || tokens.error) return fail(`${id}: ${tokens.error_description ?? tokens.error ?? 'token exchange failed'}`);
    const prof = await p.profile(tokens, input);
    if (!prof.sub) return fail(`${id} did not return an account id.`);

    const provider = PROVIDER_ENUM[id];
    const linked = await db().query<{ user_id: string }>('SELECT user_id FROM oauth_accounts WHERE provider = $1 AND provider_account_id = $2', [provider, prof.sub]);
    let userId = linked.rows[0]?.user_id;
    if (!userId) {
      const current = await resolveSession(req.cookies[SESSION_COOKIE]);
      if (current) userId = current.user_id; // explicit account linking while signed in
      else if (prof.email && prof.emailVerified) {
        const ex = await db().query<UserRow>('SELECT * FROM users WHERE email = $1', [prof.email.toLowerCase()]);
        userId = ex.rows[0]?.id;
      }
      if (!userId) {
        if (!prof.email) return fail(`${id} did not share an email address; it is required to create an account.`);
        const plan = normalizePlan(st.plan);
        const created = await db().query<UserRow>(
          'INSERT INTO users (email, display_name, requested_plan) VALUES ($1, $2, $3) RETURNING *',
          [prof.email.toLowerCase(), (prof.name ?? prof.email.split('@')[0]).slice(0, 80), plan && plan !== 'FREE' ? plan : null],
        );
        userId = created.rows[0].id;
      }
      await db().query(
        `INSERT INTO oauth_accounts (user_id, provider, provider_account_id, access_token_enc, refresh_token_enc) VALUES ($1, $2, $3, $4, $5)`,
        [userId, provider, prof.sub, encryptAtRest(tokens.access_token), encryptAtRest(tokens.refresh_token)],
      );
    } else {
      await db().query(
        `UPDATE oauth_accounts SET access_token_enc = $1, refresh_token_enc = COALESCE($2, refresh_token_enc) WHERE provider = $3 AND provider_account_id = $4`,
        [encryptAtRest(tokens.access_token), encryptAtRest(tokens.refresh_token), provider, prof.sub],
      );
    }
    reply.clearCookie('fx_oauth', { path: '/api/auth' });
    await createSession(req, reply, userId);
    return reply.redirect('/platform');
  };

  app.get('/api/auth/oauth/:provider/callback', callback);
  app.post('/api/auth/oauth/:provider/callback', callback); // Apple form_post
  app.get('/api/auth/callback/:provider', callback);
  app.post('/api/auth/callback/:provider', callback);
}
