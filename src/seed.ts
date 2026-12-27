import { graphEvent, migrate, one, pool, tx } from './db';
import { env } from './config';

/** Demo data for local use only. */
async function main() {
  if (env.production) throw new Error('Do not seed a production database');
  await migrate();
  if (await one('SELECT 1 FROM members LIMIT 1')) console.log('Database already has members; nothing seeded');
  else
    await tx(async (db) => {
      const { id: circleId } = (await one(`INSERT INTO circles (name) VALUES ('Inner Circle') RETURNING id`, [], db))!;
      const people = [
        ['Admin', 'admin@rifa.local', '+971500000001', 'RIFA', 'Management', 'admin', true],
        ['Aisha', 'aisha@rifa.local', '+971500000002', 'Aisha Travel', 'Travel', 'member', false],
        ['Bilal', 'bilal@rifa.local', '+971500000003', 'Bilal Suites', 'Hotel', 'member', false],
        ['Chitra', 'chitra@rifa.local', '+971500000004', 'Chitra Designs', 'Interiors', 'member', false],
      ] as const;
      for (const [name, email, mobile, business, category, role, sys] of people) {
        const { id } = (await one(
          `INSERT INTO members (name, email, mobile, business, category, location, is_system_admin)
           VALUES ($1,$2,$3,$4,$5,'Dubai',$6) RETURNING id`, [name, email, mobile, business, category, sys], db,
        ))!;
        await db.query(`INSERT INTO circle_members VALUES ($1,$2,$3,'active',now())`, [circleId, id, role]);
        await graphEvent(db, 'membership', circleId, id);
      }
      console.log('Seeded. Sign in as admin@rifa.local, aisha@rifa.local or bilal@rifa.local');
    });
  await pool.end();
}
void main();
