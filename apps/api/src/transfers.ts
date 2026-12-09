import { createReadStream, createWriteStream, existsSync, mkdirSync, readdirSync, rmSync, statSync } from 'node:fs';
import { unlink } from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';
import type { FastifyInstance } from 'fastify';
import { PLAN_LIMITS, RELAY_CHUNK_SIZE, type PlanTier } from '@flowera/shared';
import { config } from './config';
import { db } from './db';
import { requireAuth } from './security';

const UUID = /^[0-9a-f-]{36}$/i;

interface TransferRow {
  id: string;
  user_id: string;
  sender_device_id: string | null;
  receiver_device_id: string | null;
  file_name_enc: string;
  file_size_bytes: string | number;
  mime_type: string;
  transport_type: 'WEBRTC_P2P' | 'ENCRYPTED_RELAY';
  status: string;
  sha256_checksum: string | null;
  created_at: Date;
  completed_at: Date | null;
}

const toDTO = (t: TransferRow) => ({
  id: t.id,
  senderDeviceId: t.sender_device_id,
  receiverDeviceId: t.receiver_device_id,
  fileNameEnc: JSON.parse(t.file_name_enc),
  sizeBytes: Number(t.file_size_bytes),
  mimeType: t.mime_type,
  transport: t.transport_type,
  status: t.status,
  sha256: t.sha256_checksum,
  createdAt: new Date(t.created_at).toISOString(),
  completedAt: t.completed_at ? new Date(t.completed_at).toISOString() : null,
});

const relayPath = (transferId: string, index?: number) =>
  index === undefined ? path.join(config.relayDir, transferId) : path.join(config.relayDir, transferId, String(index).padStart(7, '0'));

/** Relay blobs are deleted on download; anything abandoned for an hour is swept. */
function sweepRelay() {
  const cutoff = Date.now() - 3600_000;
  if (!existsSync(config.relayDir)) return;
  for (const dir of readdirSync(config.relayDir)) {
    const p = path.join(config.relayDir, dir);
    try {
      if (statSync(p).mtimeMs < cutoff) rmSync(p, { recursive: true, force: true });
    } catch { /* already gone */ }
  }
}

export async function transferRoutes(app: FastifyInstance) {
  setInterval(sweepRelay, 10 * 60_000).unref();
  sweepRelay();

  app.addContentTypeParser('application/octet-stream', { parseAs: 'buffer', bodyLimit: RELAY_CHUNK_SIZE + 1024 }, (_req, body, done) => done(null, body));

  app.get('/api/transfers', { preHandler: requireAuth }, async (req) => {
    const { deviceId } = req.query as { deviceId?: string };
    const params: unknown[] = [req.principal!.userId];
    let where = 'user_id = $1';
    if (deviceId && UUID.test(deviceId)) {
      params.push(deviceId);
      where += ' AND (sender_device_id = $2 OR receiver_device_id = $2)';
    }
    const { rows } = await db().query<TransferRow>(`SELECT * FROM transfer_logs WHERE ${where} ORDER BY created_at DESC LIMIT 50`, params);
    return { transfers: rows.map(toDTO) };
  });

  app.post('/api/transfers', { preHandler: requireAuth }, async (req, reply) => {
    const p = req.principal!;
    if (!p.deviceId) return reply.code(403).send({ error: 'NOT_A_DEVICE', message: 'Register this browser as a device to send files.' });
    const b = (req.body ?? {}) as Record<string, unknown>;
    const receiver = String(b.receiverDeviceId ?? '');
    const size = Number(b.sizeBytes);
    const transport = b.transport === 'ENCRYPTED_RELAY' ? 'ENCRYPTED_RELAY' : 'WEBRTC_P2P';
    if (!UUID.test(receiver) || !Number.isFinite(size) || size < 0) return reply.code(400).send({ error: 'BAD_REQUEST' });
    const own = await db().query('SELECT 1 FROM devices WHERE id = $1 AND user_id = $2', [receiver, p.userId]);
    if (!own.rows.length) return reply.code(404).send({ error: 'RECEIVER_NOT_FOUND' });
    if (transport === 'ENCRYPTED_RELAY') {
      const { rows } = await db().query<{ plan_tier: PlanTier }>('SELECT plan_tier FROM users WHERE id = $1', [p.userId]);
      const max = PLAN_LIMITS[rows[0].plan_tier].relayMaxBytes;
      if (size > max) {
        return reply.code(402).send({
          error: 'RELAY_LIMIT',
          message: `Encrypted relay on the ${rows[0].plan_tier} plan is limited to ${Math.round(max / 1048576)} MB per file. Direct P2P has no limit.`,
        });
      }
    }
    const nameEnc = JSON.stringify(b.fileNameEnc ?? null);
    if (nameEnc.length > 4096) return reply.code(400).send({ error: 'NAME_TOO_LONG' });
    const { rows } = await db().query<TransferRow>(
      `INSERT INTO transfer_logs (user_id, sender_device_id, receiver_device_id, file_name_enc, file_size_bytes, mime_type, transport_type, status, sha256_checksum)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 'IN_PROGRESS', $8) RETURNING *`,
      [p.userId, p.deviceId, receiver, nameEnc, size, String(b.mimeType ?? 'application/octet-stream').slice(0, 200), transport, typeof b.sha256 === 'string' ? b.sha256 : null],
    );
    if (transport === 'ENCRYPTED_RELAY') mkdirSync(relayPath(rows[0].id), { recursive: true });
    return reply.code(201).send({ transfer: toDTO(rows[0]) });
  });

  app.patch('/api/transfers/:id', { preHandler: requireAuth }, async (req, reply) => {
    const id = (req.params as { id: string }).id;
    const b = (req.body ?? {}) as { status?: string; sha256?: string; transport?: string };
    if (!UUID.test(id) || !['COMPLETED', 'FAILED', 'CANCELLED', 'IN_PROGRESS'].includes(String(b.status))) return reply.code(400).send({ error: 'BAD_REQUEST' });
    const { rows } = await db().query<TransferRow>(
      `UPDATE transfer_logs SET status = $1,
         sha256_checksum = COALESCE($2, sha256_checksum),
         transport_type = COALESCE($3, transport_type),
         completed_at = CASE WHEN $1 IN ('COMPLETED','FAILED','CANCELLED') THEN now() ELSE completed_at END
       WHERE id = $4 AND user_id = $5 AND ($6::uuid IS NULL OR sender_device_id = $6 OR receiver_device_id = $6) RETURNING *`,
      [b.status, b.sha256 ?? null, b.transport === 'ENCRYPTED_RELAY' || b.transport === 'WEBRTC_P2P' ? b.transport : null, id, req.principal!.userId, req.principal!.deviceId],
    );
    if (!rows[0]) return reply.code(404).send({ error: 'NOT_FOUND' });
    if (b.status !== 'IN_PROGRESS') rmSync(relayPath(id), { recursive: true, force: true });
    return { transfer: toDTO(rows[0]) };
  });

  async function relayTransfer(id: string, userId: string) {
    if (!UUID.test(id)) return null;
    const { rows } = await db().query<TransferRow>(`SELECT * FROM transfer_logs WHERE id = $1 AND user_id = $2 AND transport_type = 'ENCRYPTED_RELAY'`, [id, userId]);
    return rows[0] ?? null;
  }

  // Upload one encrypted chunk (IV || AES-GCM ciphertext). Only the sender device may upload.
  app.post('/api/transfers/relay/:id/:index', { preHandler: requireAuth }, async (req, reply) => {
    const { id, index } = req.params as { id: string; index: string };
    const t = await relayTransfer(id, req.principal!.userId);
    if (!t || t.sender_device_id !== req.principal!.deviceId) return reply.code(404).send({ error: 'NOT_FOUND' });
    if (t.status !== 'IN_PROGRESS') return reply.code(409).send({ error: 'NOT_ACTIVE' });
    const i = Number(index);
    const maxIdx = Math.ceil(Number(t.file_size_bytes) / RELAY_CHUNK_SIZE);
    if (!Number.isInteger(i) || i < 0 || i >= Math.max(1, maxIdx)) return reply.code(400).send({ error: 'BAD_INDEX' });
    const body = req.body as Buffer;
    if (!Buffer.isBuffer(body) || body.length < 28) return reply.code(400).send({ error: 'BAD_CHUNK' });
    mkdirSync(relayPath(id), { recursive: true });
    await pipeline(Readable.from(body), createWriteStream(relayPath(id, i)));
    return { ok: true };
  });

  // Download one chunk. Only the receiver may download; the ciphertext is deleted immediately after.
  app.get('/api/transfers/relay/:id/:index', { preHandler: requireAuth }, async (req, reply) => {
    const { id, index } = req.params as { id: string; index: string };
    const t = await relayTransfer(id, req.principal!.userId);
    if (!t || t.receiver_device_id !== req.principal!.deviceId) return reply.code(404).send({ error: 'NOT_FOUND' });
    const file = relayPath(id, Number(index));
    if (!Number.isInteger(Number(index)) || !existsSync(file)) return reply.code(404).send({ error: 'CHUNK_NOT_READY' });
    const stream = createReadStream(file);
    stream.on('close', () => void unlink(file).catch(() => {}));
    return reply.type('application/octet-stream').header('Cache-Control', 'no-store').send(stream);
  });
}
