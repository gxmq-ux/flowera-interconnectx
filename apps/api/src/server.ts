import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { networkInterfaces } from 'node:os';
import path from 'node:path';
import Fastify from 'fastify';
import cookie from '@fastify/cookie';
import fastifyStatic from '@fastify/static';
import { authRoutes } from './auth';
import { config, DATA_DIR } from './config';
import { dbKind, initDb } from './db';
import { deviceRoutes } from './devices';
import { oauthRoutes, oauthStatus } from './oauth';
import { pairingRoutes } from './pairing';
import { initPush, vapidPublicKey } from './push';
import { initRealtime } from './realtime';
import { originAllowed } from './security';
import { initStore, kv } from './store';
import { transferRoutes } from './transfers';

function lanIps(): string[] {
  return Object.values(networkInterfaces())
    .flat()
    .filter((i): i is NonNullable<typeof i> => !!i && i.family === 'IPv4' && !i.internal)
    .map((i) => i.address);
}

/** Self-signed certificate for LAN testing so phones get a secure context (Web Crypto, geolocation, clipboard). */
async function lanTls(): Promise<{ key: string; cert: string }> {
  const dir = path.join(DATA_DIR, 'tls');
  mkdirSync(dir, { recursive: true });
  const ips = lanIps();
  const metaFile = path.join(dir, 'meta.json');
  const keyFile = path.join(dir, 'key.pem');
  const certFile = path.join(dir, 'cert.pem');
  const meta = existsSync(metaFile) ? JSON.parse(readFileSync(metaFile, 'utf8')) : null;
  if (meta && JSON.stringify(meta.ips) === JSON.stringify(ips) && existsSync(keyFile)) {
    return { key: readFileSync(keyFile, 'utf8'), cert: readFileSync(certFile, 'utf8') };
  }
  const selfsigned = (await import('selfsigned')).default;
  const pems = selfsigned.generate([{ name: 'commonName', value: 'FlowEra LAN' }], {
    keySize: 2048,
    days: 365,
    algorithm: 'sha256',
    extensions: [
      { name: 'basicConstraints', cA: false },
      { name: 'subjectAltName', altNames: [{ type: 2, value: 'localhost' }, { type: 7, ip: '127.0.0.1' }, ...ips.map((ip) => ({ type: 7, ip }))] },
    ],
  });
  writeFileSync(keyFile, pems.private, { mode: 0o600 });
  writeFileSync(certFile, pems.cert);
  writeFileSync(metaFile, JSON.stringify({ ips }));
  return { key: pems.private, cert: pems.cert };
}

async function main() {
  await initDb();
  await initStore();
  initPush();

  let handler: http.RequestListener | null = null;
  const app = Fastify({
    logger: { level: config.isProd ? 'info' : 'warn' },
    trustProxy: config.trustProxy,
    bodyLimit: 2 * 1024 * 1024,
    serverFactory: (h) => {
      handler = h;
      return http.createServer(h);
    },
  });

  await app.register(cookie);

  // CSRF: reject cross-origin state-changing requests (cookies are SameSite=Lax as a second layer).
  app.addHook('onRequest', async (req, reply) => {
    if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') return;
    if (/^\/api\/auth\/(oauth|callback)\//.test(req.url)) return; // Apple form_post comes from appleid.apple.com
    if (!originAllowed(req.headers.origin, req.headers.host)) return reply.code(403).send({ error: 'BAD_ORIGIN' });
  });

  app.addHook('onSend', async (_req, reply, payload) => {
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('Referrer-Policy', 'strict-origin-when-cross-origin');
    reply.header('X-Frame-Options', 'DENY');
    reply.header('Permissions-Policy', 'geolocation=(self), camera=(self), microphone=(self), display-capture=(self), clipboard-read=(self), clipboard-write=(self)');
    reply.header(
      'Content-Security-Policy',
      [
        "default-src 'self'",
        "script-src 'self'",
        "style-src 'self' 'unsafe-inline'",
        "img-src 'self' data: blob: https://*.basemaps.cartocdn.com",
        "font-src 'self' data:",
        "connect-src 'self' ws: wss:",
        "media-src 'self' blob:",
        "worker-src 'self' blob:",
        "frame-ancestors 'none'",
        "base-uri 'self'",
        "form-action 'self' https://accounts.google.com https://github.com https://login.microsoftonline.com https://appleid.apple.com",
      ].join('; '),
    );
    return payload;
  });

  app.get('/api/health', async () => ({ ok: true, db: dbKind, store: kv().kind, oauth: oauthStatus() }));
  app.get('/api/config/public', async () => ({
    iceServers: [
      { urls: config.stunUrls },
      ...(config.turn.urls.length ? [{ urls: config.turn.urls, username: config.turn.username, credential: config.turn.credential }] : []),
    ],
    turnConfigured: config.turn.urls.length > 0,
    vapidPublicKey: vapidPublicKey(),
    oauth: oauthStatus(),
  }));

  await app.register(authRoutes);
  await app.register(oauthRoutes);
  await app.register(deviceRoutes);
  await app.register(pairingRoutes);
  await app.register(transferRoutes);

  const hasWeb = existsSync(path.join(config.webDist, 'index.html'));
  if (hasWeb) {
    await app.register(fastifyStatic, { root: config.webDist, wildcard: false, index: false });
    app.setNotFoundHandler((req, reply) => {
      if (req.url.startsWith('/api/') || req.url.startsWith('/socket.io/')) return reply.code(404).send({ error: 'NOT_FOUND' });
      return reply.type('text/html').header('Cache-Control', 'no-cache').sendFile('index.html');
    });
  }

  await app.ready();
  const servers: http.Server[] = [app.server];
  let httpsServer: https.Server | null = null;
  if (config.enableLanHttps) {
    const tls = await lanTls();
    httpsServer = https.createServer(tls, (req, res) => handler!(req, res));
    servers.push(httpsServer as unknown as http.Server);
  }
  initRealtime(servers);

  await app.listen({ port: config.port, host: config.host });
  if (httpsServer) await new Promise<void>((r) => httpsServer!.listen(config.httpsPort, config.host, r));

  const lines = [
    `FlowEra InterConnectX API ready`,
    `  database : ${dbKind === 'pglite' ? 'embedded PostgreSQL (PGlite) at ./data/pg' : 'PostgreSQL via DATABASE_URL'}`,
    `  store    : ${kv().kind === 'memory' ? 'in-process TTL store (set REDIS_URL for Redis)' : 'Redis'}`,
    `  web      : ${hasWeb ? 'serving apps/web/dist' : 'not built (use Vite dev server on :5173)'}`,
    `  local    : http://localhost:${config.port}`,
    ...(httpsServer ? lanIps().map((ip) => `  LAN      : https://${ip}:${config.httpsPort}  (self-signed; accept the warning on the phone)`) : []),
  ];
  console.log(lines.join('\n'));
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
