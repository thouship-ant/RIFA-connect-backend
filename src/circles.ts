import { BadRequestException, Body, ConflictException, Controller, Delete, Get, NotFoundException, Param, Patch, Post, Query, UseGuards, ForbiddenException } from '@nestjs/common';
import { z } from 'zod';
import { circleRulesSchema, createCircleSchema, inviteSchema } from '@rifa/shared';
import { audit, Db, graphEvent, one, query, tx } from './db';
import { AuthGuard, AuthUser, requireAdmin, requireMember, SystemAdminGuard, User, uuid, Zod } from './common';
import { connections } from './graph';
import { notify } from './notify';
import { loadNotes } from './notes';

/** What a member who is not an admin sees of others: enough to choose who to refer to, no contact details. */
const PICKER_COLS = `m.id, m.name, NULL AS mobile, NULL AS email, m.business, m.category, NULL AS location, 'member' AS role, cm.status`;

const AUDIT_PAGE = 10;
const pageSchema = z.object({ before: z.string().regex(/^\d{1,18}$/).optional() });

const MEMBER_COLS = `m.id, m.name, m.mobile, m.email, m.business, m.category, m.location, cm.role, cm.status`;
const AUDIT_SQL = `SELECT a.id::text, m.name AS "actorName", a.action, a.entity_type AS "entityType", a.entity_id AS "entityId",
  a.detail, a.created_at AS "createdAt" FROM audit_log a LEFT JOIN members m ON m.id=a.actor_id`;

/** Newest first, ten at a time. `next` is passed back as `before` to get the following page. */
async function auditPage(before?: string, circleId?: string) {
  const rows = await query(
    `${AUDIT_SQL} WHERE ($1::uuid IS NULL OR a.circle_id=$1) AND ($2::bigint IS NULL OR a.id < $2) ORDER BY a.id DESC LIMIT $3`,
    [circleId ?? null, before ?? null, AUDIT_PAGE + 1], // one extra row shows whether more exist
  );
  const items = rows.slice(0, AUDIT_PAGE);
  return { items, next: rows.length > AUDIT_PAGE ? items[items.length - 1].id : null };
}

/** Finds the account by mobile or email, or creates it, then invites it to the circle. */
async function inviteToCircle(db: Db, circleId: string, i: z.output<typeof inviteSchema>, role: 'member' | 'admin') {
  const found = await query('SELECT id FROM members WHERE mobile=$1 OR email=$2', [i.mobile ?? null, i.email ?? null], db);
  if (found.length > 1) throw new ConflictException('Mobile and email belong to different accounts');
  const memberId: string =
    found[0]?.id ??
    (await one('INSERT INTO members (name, mobile, email) VALUES ($1,$2,$3) RETURNING id', [i.name, i.mobile ?? null, i.email ?? null], db))!.id;
  const added = await db.query(
    `INSERT INTO circle_members (circle_id, member_id, role) VALUES ($1,$2,$3)
     ON CONFLICT (circle_id, member_id) DO UPDATE SET status='invited', role=$3 WHERE circle_members.status='removed'`,
    [circleId, memberId, role],
  );
  if (!added.rowCount) throw new ConflictException('Already invited or a member');
  await graphEvent(db, 'membership', circleId, memberId);
  return memberId;
}

@Controller('circles/:circleId')
@UseGuards(AuthGuard)
export class CircleController {
  @Get('members')
  async members(@User() u: AuthUser, @Param('circleId', uuid) circleId: string, @Query('search') search?: string, @Query('status') status?: string) {
    const me = await requireMember(circleId, u.id);
    // Only admins see people who are not active yet, or no longer
    const wanted = me.role === 'admin' && status ? status : 'active';
    const like = `%${String(search ?? '').replace(/[\\%_]/g, '\\$&')}%`;
    const admin = me.role === 'admin';
    return query(
      `SELECT ${admin ? MEMBER_COLS : PICKER_COLS} FROM circle_members cm JOIN members m ON m.id=cm.member_id
       WHERE cm.circle_id=$1 AND cm.status=$2
         AND (m.name ILIKE $3 OR m.business ILIKE $3 OR m.category ILIKE $3${admin ? ' OR m.location ILIKE $3' : ''})
       ORDER BY m.name LIMIT 500`,
      [circleId, wanted, like],
    );
  }

  @Get('members/:memberId/connections')
  async network(@User() u: AuthUser, @Param('circleId', uuid) circleId: string, @Param('memberId', uuid) memberId: string) {
    const me = await requireMember(circleId, u.id);
    if (me.role !== 'admin' && memberId !== u.id) throw new ForbiddenException('You can only view your own network');
    return connections(circleId, memberId);
  }

  @Post('invitations')
  async invite(@User() u: AuthUser, @Param('circleId', uuid) circleId: string, @Body(new Zod(inviteSchema)) body: z.output<typeof inviteSchema>) {
    await requireAdmin(circleId, u.id);
    const memberId = await tx(async (db) => {
      const role = body.role ?? 'member';
      const id = await inviteToCircle(db, circleId, body, role);
      await audit(db, { circleId, actorId: u.id, action: 'member.invite', entityType: 'member', entityId: id, detail: { role } });
      await notify(db, [id], 'You are invited to RIFA Connect', 'Sign in with this mobile or email and save your profile to join.', 'member', id);
      return id;
    });
    return this.member(circleId, memberId);
  }

  @Patch('members/:memberId')
  async update(
    @User() u: AuthUser,
    @Param('circleId', uuid) circleId: string,
    @Param('memberId', uuid) memberId: string,
    @Body(new Zod(z.object({ status: z.enum(['active', 'removed']).optional(), role: z.enum(['member', 'admin']).optional() })))
    body: { status?: 'active' | 'removed'; role?: 'member' | 'admin' },
  ) {
    await requireAdmin(circleId, u.id);
    if (memberId === u.id) throw new BadRequestException('Ask another admin to change your own membership');
    await tx(async (db) => {
      const before = await one('SELECT role, status FROM circle_members WHERE circle_id=$1 AND member_id=$2 FOR UPDATE', [circleId, memberId], db);
      if (!before) throw new NotFoundException('Member not found');
      await db.query(
        `UPDATE circle_members SET role=COALESCE($3, role), status=COALESCE($4, status),
           joined_at=CASE WHEN $4='active' THEN COALESCE(joined_at, now()) ELSE joined_at END
         WHERE circle_id=$1 AND member_id=$2`,
        [circleId, memberId, body.role ?? null, body.status ?? null],
      );
      await audit(db, { circleId, actorId: u.id, action: 'member.update', entityType: 'member', entityId: memberId, detail: { before, after: body } });
      await graphEvent(db, 'membership', circleId, memberId);
      if (body.role && body.role !== before.role)
        await notify(db, [memberId], 'Your role changed', body.role === 'admin' ? 'You are now a circle admin.' : 'You are no longer a circle admin.', 'member', memberId);
      if (body.status === 'active' && before.status !== 'active')
        await notify(db, [memberId], 'Membership approved', 'You can now give and receive referrals.', 'member', memberId);
    });
    return this.member(circleId, memberId);
  }

  @Patch('rules')
  async rules(@User() u: AuthUser, @Param('circleId', uuid) circleId: string, @Body(new Zod(circleRulesSchema)) rules: z.output<typeof circleRulesSchema>) {
    await requireAdmin(circleId, u.id);
    await tx(async (db) => {
      await db.query('UPDATE circles SET rules=$2 WHERE id=$1', [circleId, JSON.stringify(rules)]);
      await audit(db, { circleId, actorId: u.id, action: 'circle.rules', entityType: 'circle', entityId: circleId, detail: rules });
    });
    return rules;
  }

  @Get('disputes')
  async disputes(@User() u: AuthUser, @Param('circleId', uuid) circleId: string) {
    await requireAdmin(circleId, u.id);
    return loadNotes(`n.circle_id=$1 AND n.status='disputed'`, [circleId]);
  }

  /** Uphold voids the note; reject confirms it. */
  @Post('disputes/:noteId')
  async resolve(
    @User() u: AuthUser,
    @Param('circleId', uuid) circleId: string,
    @Param('noteId', uuid) noteId: string,
    @Body(new Zod(z.object({ action: z.enum(['uphold', 'reject']) }))) { action }: { action: 'uphold' | 'reject' },
  ) {
    await requireAdmin(circleId, u.id);
    await tx(async (db) => {
      const note = await one(
        `UPDATE thanksgiving_notes SET status=$3 WHERE id=$1 AND circle_id=$2 AND status='disputed' RETURNING sender_id`,
        [noteId, circleId, action === 'uphold' ? 'void' : 'confirmed'], db,
      );
      if (!note) throw new NotFoundException('No open dispute for this note');
      await audit(db, { circleId, actorId: u.id, action: `note.dispute_${action}`, entityType: 'note', entityId: noteId });
      await graphEvent(db, 'note', circleId, noteId);
      const people = await query('SELECT member_id FROM note_recipients WHERE note_id=$1', [noteId], db);
      await notify(db, [note.sender_id, ...people.map((p) => p.member_id)], 'Dispute resolved',
        action === 'uphold' ? 'The note was voided.' : 'The note was confirmed.', 'note', noteId);
    });
    return {};
  }

  @Get('audit')
  async auditLog(@User() u: AuthUser, @Param('circleId', uuid) circleId: string, @Query(new Zod(pageSchema)) q: { before?: string }) {
    await requireAdmin(circleId, u.id);
    return auditPage(q.before, circleId);
  }

  private member(circleId: string, memberId: string) {
    return one(`SELECT ${MEMBER_COLS} FROM circle_members cm JOIN members m ON m.id=cm.member_id WHERE cm.circle_id=$1 AND m.id=$2`, [circleId, memberId]);
  }
}

@Controller()
@UseGuards(AuthGuard)
export class ContactController {
  /** Privacy: erases an outside contact on request. Referral totals stay. */
  @Delete('contacts/:id')
  async remove(@User() u: AuthUser, @Param('id', uuid) id: string) {
    await tx(async (db) => {
      const allowed = await one(
        `SELECT c.id FROM contacts c WHERE c.id=$1 AND (c.owner_id=$2 OR EXISTS (
           SELECT 1 FROM referrals r JOIN circle_members cm ON cm.circle_id=r.circle_id
           WHERE r.contact_id=c.id AND cm.member_id=$2 AND cm.role='admin' AND cm.status='active'))`,
        [id, u.id], db,
      );
      if (!allowed) throw new NotFoundException('Contact not found');
      await db.query(`UPDATE contacts SET name='Deleted contact', mobile=NULL, email=NULL, deleted_at=now() WHERE id=$1`, [id]);
      await audit(db, { actorId: u.id, action: 'contact.erase', entityType: 'contact', entityId: id });
    });
    return {};
  }
}

@Controller('admin')
@UseGuards(AuthGuard, SystemAdminGuard)
export class SystemAdminController {
  @Get('circles')
  circles() {
    return query(
      `SELECT c.id, c.name, c.currency, count(cm.member_id) FILTER (WHERE cm.status='active')::int AS members
       FROM circles c LEFT JOIN circle_members cm ON cm.circle_id=c.id GROUP BY c.id ORDER BY c.name`,
    );
  }

  @Post('circles')
  async create(@User() u: AuthUser, @Body(new Zod(createCircleSchema)) body: z.output<typeof createCircleSchema>) {
    return tx(async (db) => {
      const circle = await one('INSERT INTO circles (name, currency) VALUES ($1,$2) RETURNING id', [body.name, body.currency], db);
      const adminId = await inviteToCircle(db, circle!.id, body.admin, 'admin');
      // The first admin has nobody to approve them
      await db.query(`UPDATE circle_members SET status='active', joined_at=now() WHERE circle_id=$1 AND member_id=$2`, [circle!.id, adminId]);
      await audit(db, { circleId: circle!.id, actorId: u.id, action: 'circle.create', entityType: 'circle', entityId: circle!.id });
      return { id: circle!.id };
    });
  }

  @Get('accounts')
  accounts() {
    return query('SELECT id, name, mobile, email, status FROM members ORDER BY name LIMIT 1000');
  }

  @Patch('accounts/:id')
  async account(@User() u: AuthUser, @Param('id', uuid) id: string,
    @Body(new Zod(z.object({ status: z.enum(['active', 'suspended']) }))) { status }: { status: string }) {
    if (id === u.id) throw new BadRequestException('You cannot suspend yourself');
    await tx(async (db) => {
      const r = await db.query('UPDATE members SET status=$2 WHERE id=$1', [id, status]);
      if (!r.rowCount) throw new NotFoundException('Account not found');
      await audit(db, { actorId: u.id, action: `account.${status}`, entityType: 'member', entityId: id });
    });
    return {};
  }

  @Get('audit')
  auditLog(@Query(new Zod(pageSchema)) q: { before?: string }) {
    return auditPage(q.before);
  }
}
