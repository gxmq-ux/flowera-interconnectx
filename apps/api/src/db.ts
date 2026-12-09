import path from 'node:path';
import { config, DATA_DIR } from './config';

/** Minimal query interface satisfied by both `pg.Pool` and PGlite (identical `.query(sql, params)` shape). */
export interface Db {
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<{ rows: T[] }>;
}

const DDL = `
CREATE TABLE IF NOT EXISTS users (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  email TEXT NOT NULL UNIQUE,
  password_hash TEXT,
  display_name TEXT NOT NULL,
  plan_tier TEXT NOT NULL DEFAULT 'FREE' CHECK (plan_tier IN ('FREE','PRO','MESH')),
  requested_plan TEXT CHECK (requested_plan IN ('FREE','PRO','MESH')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS oauth_accounts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  provider TEXT NOT NULL CHECK (provider IN ('GOOGLE','APPLE','GITHUB','MICROSOFT')),
  provider_account_id TEXT NOT NULL,
  access_token_enc TEXT,
  refresh_token_enc TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (provider, provider_account_id)
);

CREATE TABLE IF NOT EXISTS sessions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  user_agent TEXT,
  ip_address TEXT,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS sessions_user_idx ON sessions(user_id);

CREATE TABLE IF NOT EXISTS devices (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  os_family TEXT NOT NULL CHECK (os_family IN ('APPLE_MACOS','APPLE_IOS','WINDOWS','ANDROID','LINUX','WEB_GENERIC')),
  device_type TEXT NOT NULL CHECK (device_type IN ('DESKTOP','MOBILE','TABLET','BROWSER')),
  client_mode TEXT NOT NULL CHECK (client_mode IN ('WEB_PWA','COMPANION_AGENT')),
  public_key_jwk TEXT NOT NULL,
  device_secret_hash TEXT NOT NULL UNIQUE,
  is_online BOOLEAN NOT NULL DEFAULT false,
  last_seen_at TIMESTAMPTZ,
  last_location_enc TEXT,
  capabilities_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  push_subscription_json JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS devices_user_idx ON devices(user_id);

CREATE TABLE IF NOT EXISTS pairing_sessions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  code_8digit TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','COMPLETED','EXPIRED','REVOKED')),
  expires_at TIMESTAMPTZ NOT NULL,
  consumed_by_device_id UUID REFERENCES devices(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS pairing_code_idx ON pairing_sessions(code_8digit);

CREATE TABLE IF NOT EXISTS transfer_logs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  sender_device_id UUID REFERENCES devices(id) ON DELETE SET NULL,
  receiver_device_id UUID REFERENCES devices(id) ON DELETE SET NULL,
  file_name_enc TEXT NOT NULL,
  file_size_bytes BIGINT NOT NULL,
  mime_type TEXT NOT NULL,
  transport_type TEXT NOT NULL CHECK (transport_type IN ('WEBRTC_P2P','ENCRYPTED_RELAY')),
  status TEXT NOT NULL CHECK (status IN ('IN_PROGRESS','COMPLETED','FAILED','CANCELLED')),
  sha256_checksum TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  completed_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS transfer_user_idx ON transfer_logs(user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS password_resets (
  token_hash TEXT PRIMARY KEY,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at TIMESTAMPTZ NOT NULL,
  used_at TIMESTAMPTZ
);
`;

let dbInstance: Db | null = null;
export let dbKind: 'postgres' | 'pglite' = 'pglite';

export async function initDb(): Promise<Db> {
  if (dbInstance) return dbInstance;
  if (config.databaseUrl) {
    const pg = await import('pg');
    const isLocalDb = /localhost|127\.0\.0\.1/.test(config.databaseUrl);
    const pool = new pg.default.Pool({
      connectionString: config.databaseUrl,
      ...(isLocalDb ? {} : { ssl: { rejectUnauthorized: false } }),
    });
    dbInstance = pool as unknown as Db;
    dbKind = 'postgres';
    await pool.query('CREATE EXTENSION IF NOT EXISTS pgcrypto').catch(() => {});
  } else {
    // Embedded PostgreSQL (WASM build of real Postgres) persisted to ./data/pg.
    const { PGlite } = await import('@electric-sql/pglite');
    const lite = new PGlite(path.join(DATA_DIR, 'pg'));
    await lite.waitReady;
    dbInstance = lite as unknown as Db;
    dbKind = 'pglite';
  }
  // PGlite's .query does not accept multiple statements; use exec where available.
  const anyDb = dbInstance as unknown as { exec?: (sql: string) => Promise<unknown> };
  if (anyDb.exec) await anyDb.exec(DDL);
  else await dbInstance.query(DDL);
  // Nobody is online at boot; presence is rebuilt from live sockets.
  await dbInstance.query('UPDATE devices SET is_online = false WHERE is_online = true');
  return dbInstance;
}

export function db(): Db {
  if (!dbInstance) throw new Error('Database not initialised');
  return dbInstance;
}
