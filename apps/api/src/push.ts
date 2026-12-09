import webpush from 'web-push';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { config, DATA_DIR } from './config';
import { db } from './db';

let vapid: { publicKey: string; privateKey: string } | null = null;

/** VAPID keys come from env or are generated once and persisted alongside the other server secrets. */
export function initPush() {
  if (config.vapid.publicKey && config.vapid.privateKey) {
    vapid = { publicKey: config.vapid.publicKey, privateKey: config.vapid.privateKey };
  } else {
    const file = path.join(DATA_DIR, 'vapid.json');
    if (existsSync(file)) vapid = JSON.parse(readFileSync(file, 'utf8'));
    else {
      vapid = webpush.generateVAPIDKeys();
      writeFileSync(file, JSON.stringify(vapid), { mode: 0o600 });
    }
  }
  webpush.setVapidDetails(config.vapid.subject, vapid!.publicKey, vapid!.privateKey);
}

export const vapidPublicKey = () => vapid?.publicKey ?? '';

/**
 * Offline fallback for rpc:notify. The notification body is end-to-end encrypted and unreadable by the
 * server, so the push carries only the sender's device name; the full message is delivered next time
 * the target connects.
 */
export async function sendPush(targetDeviceId: string, fromDeviceId: string): Promise<boolean> {
  const { rows } = await db().query<{ push_subscription_json: unknown; sender: string }>(
    `SELECT t.push_subscription_json, s.name AS sender FROM devices t, devices s WHERE t.id = $1 AND s.id = $2`,
    [targetDeviceId, fromDeviceId],
  );
  const sub = rows[0]?.push_subscription_json;
  if (!sub) return false;
  const subscription = typeof sub === 'string' ? JSON.parse(sub) : sub;
  try {
    await webpush.sendNotification(subscription, JSON.stringify({ title: 'FlowEra', body: `${rows[0].sender} sent you a notification.` }), { TTL: 3600 });
    return true;
  } catch (e) {
    const code = (e as { statusCode?: number }).statusCode;
    if (code === 404 || code === 410) await db().query('UPDATE devices SET push_subscription_json = NULL WHERE id = $1', [targetDeviceId]);
    return false;
  }
}
