import { one, pool, query } from './db';
import { graph } from './infra';

const run = async (cypher: string, params: Record<string, unknown>) => (await graph.executeQuery(cypher, params)).records;
const member = (v: string, p: string) => `MERGE (${v}:Member {id: ${p}.id}) SET ${v}.name = ${p}.name`;

/** Copies the current PostgreSQL state of one item into Neo4j. Safe to repeat. */
async function project(e: { kind: string; circle_id: string; entity_id: string }) {
  if (e.kind === 'membership') {
    const m = await one(
      `SELECT m.id, m.name, cm.status, c.name AS circle FROM circle_members cm
       JOIN members m ON m.id=cm.member_id JOIN circles c ON c.id=cm.circle_id WHERE cm.circle_id=$1 AND cm.member_id=$2`,
      [e.circle_id, e.entity_id],
    );
    if (!m) return;
    await run(
      `${member('m', '$m')} MERGE (c:Circle {id: $circleId}) SET c.name = $m.circle
       MERGE (m)-[r:MEMBER_OF]->(c) SET r.status = $m.status`,
      { m, circleId: e.circle_id },
    );
  } else if (e.kind === 'referral') {
    const r = await one(
      `SELECT a.id AS aid, a.name AS aname, b.id AS bid, b.name AS bname, r.status FROM referrals r
       JOIN members a ON a.id=r.referrer_id JOIN members b ON b.id=r.receiver_id WHERE r.id=$1`,
      [e.entity_id],
    );
    if (!r) return;
    await run(
      `${member('a', '$a')} ${member('b', '$b')}
       MERGE (a)-[x:REFERRED {referralId: $id}]->(b) SET x.circleId = $circleId, x.status = $status`,
      { a: { id: r.aid, name: r.aname }, b: { id: r.bid, name: r.bname }, id: e.entity_id, circleId: e.circle_id, status: r.status },
    );
  } else {
    await run('MATCH ()-[x {noteId: $id}]->() DELETE x', { id: e.entity_id });
    const rows = await query(
      `SELECT s.id AS sid, s.name AS sname, m.id AS mid, m.name AS mname, nr.credit_role FROM thanksgiving_notes n
       JOIN note_recipients nr ON nr.note_id=n.id JOIN members s ON s.id=n.sender_id JOIN members m ON m.id=nr.member_id
       WHERE n.id=$1 AND n.status IN ('sent','confirmed')`,
      [e.entity_id],
    );
    for (const r of rows) {
      const params = { s: { id: r.sid, name: r.sname }, m: { id: r.mid, name: r.mname }, id: e.entity_id, circleId: e.circle_id };
      await run(`${member('s', '$s')} ${member('m', '$m')} MERGE (s)-[x:THANKED {noteId: $id}]->(m) SET x.circleId = $circleId`, params);
      if (r.credit_role === 'spender')
        await run(`${member('s', '$s')} ${member('m', '$m')} MERGE (m)-[x:SPENT_WITH {noteId: $id}]->(s) SET x.circleId = $circleId`, params);
    }
  }
}

export async function syncGraph() {
  const c = await pool.connect();
  try {
    // One projector at a time keeps events in order
    if (!(await one('SELECT pg_try_advisory_lock(727002) AS ok', [], c))!.ok) return;
    try {
      for (const e of await query('SELECT * FROM graph_events ORDER BY id LIMIT 200', [], c)) {
        await project(e);
        await c.query('DELETE FROM graph_events WHERE id=$1', [e.id]);
      }
    } finally {
      await c.query('SELECT pg_advisory_unlock(727002)');
    }
  } finally {
    c.release();
  }
}

export async function connections(circleId: string, memberId: string) {
  const records = await run(
    `MATCH (me:Member {id: $memberId})-[x:REFERRED|SPENT_WITH|THANKED]-(o:Member) WHERE x.circleId = $circleId
     RETURN o.id AS memberId, o.name AS name, type(x) AS relation,
            CASE WHEN startNode(x) = me THEN 'out' ELSE 'in' END AS direction, count(x) AS count
     ORDER BY count DESC`,
    { circleId, memberId },
  );
  return records.map((r) => r.toObject());
}
