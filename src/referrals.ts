import { BadRequestException, Body, ConflictException, Controller, ForbiddenException, Get, NotFoundException, Param, Patch, Post, Query, UseGuards } from '@nestjs/common';
import { z } from 'zod';
import { createReferralSchema, label, privateNoteSchema, Referral, REFERRAL_STATUSES, REFERRAL_TYPES, ReferralStatus, STATUS_MOVES, statusChangeSchema } from '@rifa/shared';
import { audit, graphEvent, one, query, tx } from './db';
import { AuthGuard, AuthUser, requireMember, User, uuid, Zod } from './common';
import { notify } from './notify';
import { convert, quote } from './fx';

const SELECT = `SELECT r.id, r.circle_id AS "circleId", r.referrer_id AS "referrerId", a.name AS "referrerName",
  r.receiver_id AS "receiverId", b.name AS "receiverName", r.type, r.referred_member_id AS "referredMemberId",
  COALESCE(rm.name, c.name) AS "referredName", COALESCE(rm.mobile, c.mobile) AS "referredMobile",
  COALESCE(rm.email, c.email) AS "referredEmail", r.contact_id AS "contactId", r.opportunity, r.description,
  r.expected_value AS "expectedValue", r.expected_date AS "expectedDate", r.expected_currency AS "expectedCurrency",
  r.expected_base_amount AS "expectedBaseAmount", r.expected_fx_rate AS "expectedFxRate", r.expected_fx_date AS "expectedFxDate", r.priority, r.status,
  r.decline_reason AS "declineReason", r.private_note AS "privateNote", r.created_at AS "createdAt"
  FROM referrals r JOIN members a ON a.id=r.referrer_id JOIN members b ON b.id=r.receiver_id
  LEFT JOIN members rm ON rm.id=r.referred_member_id LEFT JOIN contacts c ON c.id=r.contact_id`;

/** REF-06: the receiver's private note never leaves for anyone else. */
const present = (r: Referral, userId: string): Referral => {
  if (r.receiverId === userId) return r;
  const { privateNote: _, ...rest } = r;
  return rest;
};

async function load(id: string, userId: string): Promise<Referral> {
  const r = await one<Referral>(`${SELECT} WHERE r.id=$1`, [id]);
  if (!r) throw new NotFoundException('Referral not found');
  const me = await requireMember(r.circleId, userId);
  if (r.referrerId !== userId && r.receiverId !== userId && me.role !== 'admin') throw new NotFoundException('Referral not found');
  return r;
}

const listSchema = z.object({
  circleId: z.uuid(),
  direction: z.enum(['given', 'received']).optional(),
  type: z.enum(REFERRAL_TYPES).optional(),
  status: z.enum(REFERRAL_STATUSES).optional(),
  from: z.iso.date().optional(),
  to: z.iso.date().optional(),
});

@Controller('referrals')
@UseGuards(AuthGuard)
export class ReferralController {
  @Get()
  async list(@User() u: AuthUser, @Query(new Zod(listSchema)) q: z.output<typeof listSchema>) {
    await requireMember(q.circleId, u.id);
    const params: unknown[] = [q.circleId, u.id];
    const where = ['r.circle_id=$1'];
    if (q.direction === 'given') where.push('r.referrer_id=$2');
    else if (q.direction === 'received') where.push('r.receiver_id=$2');
    else where.push('(r.referrer_id=$2 OR r.receiver_id=$2)');
    const add = (sql: string, v: unknown) => { params.push(v); where.push(sql.replace('?', `$${params.length}`)); };
    if (q.type) add('r.type=?', q.type);
    if (q.status) add('r.status=?', q.status);
    if (q.from) add('r.created_at >= ?::date', q.from);
    if (q.to) add('r.created_at < ?::date + 1', q.to);
    const rows = await query<Referral>(`${SELECT} WHERE ${where.join(' AND ')} ORDER BY r.created_at DESC LIMIT 500`, params);
    return rows.map((r) => present(r, u.id));
  }

  @Get(':id')
  async get(@User() u: AuthUser, @Param('id', uuid) id: string) {
    const r = await load(id, u.id);
    const history = await query(
      `SELECT h.old_status AS "oldStatus", h.new_status AS "newStatus", m.name AS "changedByName", h.changed_at AS "changedAt"
       FROM referral_history h JOIN members m ON m.id=h.changed_by WHERE h.referral_id=$1 ORDER BY h.id`,
      [id],
    );
    return { ...present(r, u.id), history };
  }

  @Post()
  async create(@User() u: AuthUser, @Body(new Zod(createReferralSchema)) b: z.output<typeof createReferralSchema>) {
    const circle = await requireMember(b.circleId, u.id);
    if (b.receiverId === u.id) throw new BadRequestException('You cannot refer to yourself as receiver');
    const active = (id: string) =>
      one(`SELECT 1 FROM circle_members cm JOIN members m ON m.id=cm.member_id
           WHERE cm.circle_id=$1 AND m.id=$2 AND cm.status='active' AND m.status='active'`, [b.circleId, id]);
    if (!(await active(b.receiverId))) throw new BadRequestException('Receiver is not an active member');
    const inside = b.type === 'inside';
    if (inside) {
      if (b.referredMemberId === b.receiverId) throw new BadRequestException('The receiver cannot be the referred person');
      if (!(await active(b.referredMemberId!))) throw new BadRequestException('Referred member is not active');
    }

    // Looked up before the transaction so a slow rate service holds no locks
    const fx = b.expectedValue ? await quote(b.expectedCurrency, circle.currency) : null;

    const id = await tx(async (db) => {
      // Serialises referrals to one receiver so the duplicate check cannot be raced
      await db.query('SELECT pg_advisory_xact_lock(hashtext($1))', [b.receiverId]);
      if (!b.confirmDuplicate) {
        const dup = await one(
          `SELECT r.created_at FROM referrals r LEFT JOIN contacts c ON c.id=r.contact_id
           WHERE r.circle_id=$1 AND r.receiver_id=$2 AND r.created_at > now() - make_interval(days => $3)
             AND (r.referred_member_id=$4 OR c.mobile=$5 OR c.email=$6) LIMIT 1`,
          [b.circleId, b.receiverId, circle.rules.duplicateWindowDays,
            inside ? b.referredMemberId : null, inside ? null : b.contact!.mobile ?? null, inside ? null : b.contact!.email ?? null], db,
        );
        if (dup)
          throw new ConflictException({
            code: 'DUPLICATE',
            message: `This person was already referred to this receiver in the last ${circle.rules.duplicateWindowDays} days.`,
          });
      }
      const contactId = inside ? null : (await one(
        'INSERT INTO contacts (owner_id, name, mobile, email, consent_at) VALUES ($1,$2,$3,$4,now()) RETURNING id',
        [u.id, b.contact!.name, b.contact!.mobile ?? null, b.contact!.email ?? null], db,
      ))!.id;
      const { id } = (await one(
        `INSERT INTO referrals (circle_id, referrer_id, receiver_id, type, referred_member_id, contact_id, opportunity,
           description, expected_value, expected_date, priority, expected_currency, expected_base_amount, expected_fx_rate, expected_fx_date)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) RETURNING id`,
        [b.circleId, u.id, b.receiverId, b.type, inside ? b.referredMemberId : null, contactId, b.opportunity,
          b.description, b.expectedValue ?? null, b.expectedDate ?? null, b.priority,
          fx && b.expectedCurrency, fx && convert(b.expectedValue!, fx), fx?.rate ?? null, fx?.date ?? null], db,
      ))!;
      await db.query(`INSERT INTO referral_history (referral_id, new_status, changed_by) VALUES ($1,'sent',$2)`, [id, u.id]);
      await audit(db, { circleId: b.circleId, actorId: u.id, action: 'referral.create', entityType: 'referral', entityId: id });
      await graphEvent(db, 'referral', b.circleId, id);
      await notify(db, [b.receiverId], 'New referral', `${u.name} sent you a ${label(b.opportunity).toLowerCase()} referral.`, 'referral', id);
      return id;
    });
    return present(await load(id, u.id), u.id);
  }

  @Patch(':id/status')
  async status(@User() u: AuthUser, @Param('id', uuid) id: string,
    @Body(new Zod(statusChangeSchema)) b: { status: ReferralStatus; reason?: string }) {
    const r = await load(id, u.id);
    if (r.receiverId !== u.id) throw new ForbiddenException('Only the receiver can change the status');
    await tx(async (db) => {
      const { status: old } = (await one('SELECT status FROM referrals WHERE id=$1 FOR UPDATE', [id], db))!;
      if (!STATUS_MOVES[old as ReferralStatus].includes(b.status))
        throw new ConflictException(`A referral cannot move from ${label(old)} to ${label(b.status)}`);
      await db.query('UPDATE referrals SET status=$2, decline_reason=$3 WHERE id=$1', [id, b.status, b.status === 'declined' ? b.reason : null]);
      await db.query('INSERT INTO referral_history (referral_id, old_status, new_status, changed_by) VALUES ($1,$2,$3,$4)', [id, old, b.status, u.id]);
      await audit(db, { circleId: r.circleId, actorId: u.id, action: 'referral.status', entityType: 'referral', entityId: id, detail: { from: old, to: b.status } });
      await graphEvent(db, 'referral', r.circleId, id);
      await notify(db, [r.referrerId], `Referral ${label(b.status).toLowerCase()}`,
        `${u.name} marked your referral of ${r.referredName} as ${label(b.status).toLowerCase()}.`, 'referral', id);
      if (b.status === 'closed_won')
        await notify(db, [u.id], 'Send a Thanksgiving note', `Thank ${r.referrerName} for referring ${r.referredName}.`, 'referral', id);
    });
    return present(await load(id, u.id), u.id);
  }

  @Patch(':id/private-note')
  async privateNote(@User() u: AuthUser, @Param('id', uuid) id: string, @Body(new Zod(privateNoteSchema)) b: { privateNote: string }) {
    const r = await load(id, u.id);
    if (r.receiverId !== u.id) throw new ForbiddenException('Only the receiver can keep private notes');
    await tx(async (db) => {
      await db.query('UPDATE referrals SET private_note=$2 WHERE id=$1', [id, b.privateNote || null]);
      // The text is deliberately left out of the log that admins read
      await audit(db, { circleId: r.circleId, actorId: u.id, action: 'referral.private_note', entityType: 'referral', entityId: id });
    });
    return load(id, u.id);
  }
}
