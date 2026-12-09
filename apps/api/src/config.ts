import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
export const ROOT_DIR = path.resolve(here, '../../..');
export const DATA_DIR = path.resolve(process.env.DATA_DIR ?? path.join(ROOT_DIR, 'data'));
mkdirSync(DATA_DIR, { recursive: true });

/** Persisted server secrets: generated once with a CSPRNG, never hard-coded. Env vars take precedence. */
function persistentSecret(name: string, envName: string, bytes = 32): string {
  const fromEnv = process.env[envName];
  if (fromEnv) return fromEnv;
  const file = path.join(DATA_DIR, 'secrets.json');
  const secrets: Record<string, string> = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
  if (!secrets[name]) {
    secrets[name] = randomBytes(bytes).toString('base64url');
    writeFileSync(file, JSON.stringify(secrets, null, 2), { mode: 0o600 });
  }
  return secrets[name];
}

const port = Number(process.env.PORT ?? 4000);
const isCloud = process.env.NODE_ENV === 'production' || Boolean(process.env.RENDER) || Boolean(process.env.K_SERVICE);

export const config = {
  port,
  httpsPort: process.env.HTTPS_PORT ? Number(process.env.HTTPS_PORT) : 4443,
  enableLanHttps: process.env.ENABLE_LAN_HTTPS ? process.env.ENABLE_LAN_HTTPS !== 'false' : !isCloud,
  host: process.env.HOST ?? '0.0.0.0',
  isProd: isCloud,
  trustProxy: process.env.TRUST_PROXY ? process.env.TRUST_PROXY === 'true' : isCloud,
  /** Public origin used in QR codes, OAuth redirect URIs and reset emails. */
  appUrl: (process.env.APP_URL ?? process.env.RENDER_EXTERNAL_URL ?? `http://localhost:${port}`).replace(/\/$/, ''),
  /** Vite dev server origin, allowed for CORS/origin checks in development. */
  devWebOrigin: process.env.DEV_WEB_ORIGIN ?? 'http://localhost:5173',
  databaseUrl: process.env.DATABASE_URL ?? '',
  redisUrl: process.env.REDIS_URL ?? '',
  sessionTtlDays: Number(process.env.SESSION_TTL_DAYS ?? 30),
  serverSecret: persistentSecret('serverSecret', 'SERVER_SECRET'),
  tokenEncKey: persistentSecret('tokenEncKey', 'TOKEN_ENCRYPTION_KEY'),
  smtp: {
    url: process.env.SMTP_URL ?? '',
    from: process.env.MAIL_FROM ?? 'FlowEra <no-reply@flowera.local>',
  },
  turn: {
    urls: (process.env.TURN_URLS ?? '').split(',').map((s) => s.trim()).filter(Boolean),
    username: process.env.TURN_USERNAME ?? '',
    credential: process.env.TURN_CREDENTIAL ?? '',
  },
  stunUrls: (process.env.STUN_URLS ?? 'stun:stun.l.google.com:19302,stun:stun.cloudflare.com:3478')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean),
  vapid: {
    subject: process.env.VAPID_SUBJECT ?? 'mailto:admin@flowera.local',
    publicKey: process.env.VAPID_PUBLIC_KEY ?? '',
    privateKey: process.env.VAPID_PRIVATE_KEY ?? '',
  },
  oauth: {
    google: { clientId: process.env.GOOGLE_CLIENT_ID ?? '', clientSecret: process.env.GOOGLE_CLIENT_SECRET ?? '' },
    github: { clientId: process.env.GITHUB_CLIENT_ID ?? '', clientSecret: process.env.GITHUB_CLIENT_SECRET ?? '' },
    microsoft: {
      clientId: process.env.MICROSOFT_CLIENT_ID ?? '',
      clientSecret: process.env.MICROSOFT_CLIENT_SECRET ?? '',
      tenant: process.env.MICROSOFT_TENANT ?? 'common',
    },
    apple: {
      clientId: process.env.APPLE_CLIENT_ID ?? '',
      teamId: process.env.APPLE_TEAM_ID ?? '',
      keyId: process.env.APPLE_KEY_ID ?? '',
      privateKey: (process.env.APPLE_PRIVATE_KEY ?? '').replace(/\\n/g, '\n'),
    },
  },
  relayDir: path.join(DATA_DIR, 'relay'),
  webDist: path.join(ROOT_DIR, 'apps/web/dist'),
};

mkdirSync(config.relayDir, { recursive: true });
