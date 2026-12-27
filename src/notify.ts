import { readFileSync } from 'node:fs';
import path from 'node:path';
import { env, ROOT } from './config';
import { Db, query } from './db';
import { sendEmail } from './infra';

/** Writes the in-app notification; the worker then delivers push and email. */
export async function notify(db: Db, memberIds: string[], title: string, body: string, entityType: 'referral' | 'note' | 'member', entityId: string) {
  for (const memberId of new Set(memberIds))
    await db.query('INSERT INTO notifications (member_id, title, body, entity_type, entity_id) VALUES ($1,$2,$3,$4,$5)', [
      memberId, title, body, entityType, entityId,
    ]);
}

let messaging: import('firebase-admin/messaging').Messaging | null | undefined;
function fcm() {
  if (messaging !== undefined) return messaging;
  if (!env.fcmServiceAccount) return (messaging = null);
  const { initializeApp, cert } = require('firebase-admin/app') as typeof import('firebase-admin/app');
  const { getMessaging } = require('firebase-admin/messaging') as typeof import('firebase-admin/messaging');
  const account = JSON.parse(readFileSync(path.resolve(ROOT, env.fcmServiceAccount), 'utf8'));
  return (messaging = getMessaging(initializeApp({ credential: cert(account) })));
}

export async function deliverNotifications() {
  const pending = await query(
    `SELECT n.id, n.member_id, n.title, n.body, n.entity_type, n.entity_id, m.email
     FROM notifications n JOIN members m ON m.id = n.member_id
     WHERE n.delivered_at IS NULL AND n.attempts < 5 ORDER BY n.created_at LIMIT 50`,
  );
  for (const n of pending) {
    try {
      const push = fcm();
      if (push) {
        const tokens = (await query('SELECT token FROM device_tokens WHERE member_id=$1', [n.member_id])).map((r) => r.token);
        if (tokens.length) {
          const res = await push.sendEachForMulticast({
            tokens,
            notification: { title: n.title, body: n.body },
            data: { entityType: n.entity_type ?? '', entityId: n.entity_id ?? '' },
          });
          const dead = tokens.filter((_, i) => res.responses[i].error?.code === 'messaging/registration-token-not-registered');
          if (dead.length) await query('DELETE FROM device_tokens WHERE token = ANY($1)', [dead]);
        }
      }
      if (n.email) await sendEmail(n.email, n.title, n.body);
      await query('UPDATE notifications SET delivered_at=now() WHERE id=$1', [n.id]);
    } catch (e) {
      console.error('Notification delivery failed', n.id, (e as Error).message);
      await query('UPDATE notifications SET attempts=attempts+1 WHERE id=$1', [n.id]);
    }
  }
}
