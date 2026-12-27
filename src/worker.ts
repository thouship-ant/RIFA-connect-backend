import { Queue, Worker } from 'bullmq';
import { migrate, query, tx } from './db';
import { redis } from './infra';
import { syncGraph } from './graph';
import { deliverNotifications, notify } from './notify';

/** REF-07: one reminder for a referral left unanswered. */
async function remind() {
  await tx(async (db) => {
    const due = await query(
      `UPDATE referrals r SET reminded_at=now() FROM circles c, members m
       WHERE c.id=r.circle_id AND m.id=r.referrer_id AND r.status='sent' AND r.reminded_at IS NULL
         AND r.created_at < now() - make_interval(days => (c.rules->>'reminderDays')::int)
       RETURNING r.id, r.receiver_id, m.name`, [], db,
    );
    for (const r of due) await notify(db, [r.receiver_id], 'Referral waiting', `The referral from ${r.name} still needs your answer.`, 'referral', r.id);
  });
}

async function main() {
  await migrate();
  const queue = new Queue('rifa', { connection: redis });
  await queue.upsertJobScheduler('deliver', { every: 5000 }, { opts: { removeOnComplete: true, removeOnFail: 50 } });
  await queue.upsertJobScheduler('graph', { every: 5000 }, { opts: { removeOnComplete: true, removeOnFail: 50 } });
  await queue.upsertJobScheduler('remind', { every: 60_000 }, { opts: { removeOnComplete: true, removeOnFail: 50 } });
  const jobs: Record<string, () => Promise<unknown>> = { deliver: deliverNotifications, graph: syncGraph, remind };
  const worker = new Worker('rifa', async (job) => jobs[job.name]?.(), { connection: redis, concurrency: 3 });
  worker.on('failed', (job, e) => console.error(`Job ${job?.name} failed:`, e.message));
  console.log('Worker running');
}
void main();
