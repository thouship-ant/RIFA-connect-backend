import { migrate, pool, query } from './db';
import { graph, redis } from './infra';
import { syncGraph } from './graph';

async function main() {
  await migrate();
  await graph.executeQuery('MATCH (n) DETACH DELETE n');
  await query(`INSERT INTO graph_events (kind, circle_id, entity_id)
    SELECT 'membership', circle_id, member_id FROM circle_members
    UNION ALL SELECT 'referral', circle_id, id FROM referrals
    UNION ALL SELECT 'note', circle_id, id FROM thanksgiving_notes`);
  while ((await query('SELECT 1 FROM graph_events LIMIT 1')).length) await syncGraph();
  console.log('Graph rebuilt');
  await Promise.all([pool.end(), graph.close(), redis.quit()]);
}
void main();
