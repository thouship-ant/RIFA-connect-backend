import { BadRequestException, Body, ConflictException, Controller, ForbiddenException, Get, NotFoundException, Param, Patch, Post, Query, UseGuards } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { ATTACHMENT_TYPES, createNoteSchema, fitsCurrency, MAX_ATTACHMENT_BYTES, money, ThanksgivingNote, updateNoteSchema, uploadUrlSchema } from '@rifa/shared';
import { audit, graphEvent, one, query, tx } from './db';
import { headObject, signDownload, signUpload } from './infra';
import { AuthGuard, AuthUser, requireMember, User, uuid, Zod } from './common';
import { notify } from './notify';
import { convert, quote } from './fx';

export function loadNotes(where: string, params: unknown[]) {
  return query<ThanksgivingNote>(
    `SELECT n.id, n.circle_id AS "circleId", n.sender_id AS "senderId", s.name AS "senderName", n.referral_id AS "referralId",
       n.type, n.business_kind AS "businessKind", n.amount, n.currency, n.base_amount AS "baseAmount", n.base_currency AS "baseCurrency",
       n.fx_rate AS "fxRate", n.fx_date AS "fxDate", n.fx_source AS "fxSource", n.spent_on AS "spentOn", n.message, n.status,
       n.dispute_reason AS "disputeReason", n.created_at AS "createdAt",
       n.created_at + make_interval(hours => (c.rules->>'noteEditHours')::int) AS "editableUntil",
       (SELECT json_agg(json_build_object('memberId', m.id, 'name', m.name, 'creditRole', nr.credit_role) ORDER BY nr.credit_role)
          FROM note_recipients nr JOIN members m ON m.id=nr.member_id WHERE nr.note_id=n.id) AS recipients,
       (SELECT a.id FROM attachments a WHERE a.note_id=n.id LIMIT 1) AS "attachmentId"
     FROM thanksgiving_notes n JOIN members s ON s.id=n.sender_id JOIN circles c ON c.id=n.circle_id
     WHERE ${where} ORDER BY n.created_at DESC LIMIT 500`,
    params,
  );
}

/** TG-08: sender, recipients and circle admins only. */
async function loadOne(id: string, userId: string) {
  const [note] = await loadNotes('n.id=$1', [id]);
  if (!note) throw new NotFoundException('Note not found');
  const me = await requireMember(note.circleId, userId);
  if (note.senderId !== userId && me.role !== 'admin' && !note.recipients.some((r) => r.memberId === userId))
    throw new NotFoundException('Note not found');
  return note;
}

const listSchema = z.object({ circleId: z.uuid(), box: z.enum(['sent', 'received']).optional(), referralId: z.uuid().optional() });

@Controller('thanksgiving-notes')
@UseGuards(AuthGuard)
export class NoteController {
  @Get()
  async list(@User() u: AuthUser, @Query(new Zod(listSchema)) q: z.output<typeof listSchema>) {
    await requireMember(q.circleId, u.id);
    const received = 'EXISTS (SELECT 1 FROM note_recipients x WHERE x.note_id=n.id AND x.member_id=$2)';
    const mine = q.box === 'sent' ? 'n.sender_id=$2' : q.box === 'received' ? received : `(n.sender_id=$2 OR ${received})`;
    const params: unknown[] = [q.circleId, u.id];
    if (q.referralId) params.push(q.referralId);
    return loadNotes(`n.circle_id=$1 AND ${mine}${q.referralId ? ' AND n.referral_id=$3' : ''}`, params);
  }

  @Get(':id')
  get(@User() u: AuthUser, @Param('id', uuid) id: string) {
    return loadOne(id, u.id);
  }

  @Post()
  async create(@User() u: AuthUser, @Body(new Zod(createNoteSchema)) b: z.output<typeof createNoteSchema>) {
    const circle = await requireMember(b.circleId, u.id);
    const fx = await quote(b.currency, circle.currency);
    const baseAmount = convert(b.amount, fx);

    let file: { contentType: string; size: number } | null = null;
    if (b.attachmentKey) {
      if (!b.attachmentKey.startsWith(`bills/${u.id}/`)) throw new ForbiddenException('That file is not yours');
      const head = await headObject(b.attachmentKey);
      if (!head) throw new BadRequestException('The bill was not uploaded');
      const type = head.ContentType ?? '';
      if (!(ATTACHMENT_TYPES as readonly string[]).includes(type) || (head.ContentLength ?? 0) > MAX_ATTACHMENT_BYTES)
        throw new BadRequestException('Attach a JPG, PNG or PDF up to 10 MB');
      file = { contentType: type, size: head.ContentLength! };
    }

    const id = await tx(async (db) => {
      // Recipients and inside/outside come from the records, never from the client
      let type: 'inside' | 'outside' = 'inside';
      const recipients: { id: string; role: 'referrer' | 'spender' }[] = [];
      if (b.referralId) {
        const r = await one('SELECT * FROM referrals WHERE id=$1 AND circle_id=$2', [b.referralId, b.circleId], db);
        if (!r || r.receiver_id !== u.id) throw new ForbiddenException('Only the receiver can thank for this referral');
        if (r.status !== 'closed_won') throw new ConflictException('Mark the referral Closed won first');
        type = r.type;
        recipients.push({ id: r.referrer_id, role: 'referrer' });
        if (r.referred_member_id) recipients.push({ id: r.referred_member_id, role: 'spender' });
      } else {
        if (b.spenderId === u.id) throw new BadRequestException('You cannot thank yourself');
        const ok = await one(`SELECT 1 FROM circle_members WHERE circle_id=$1 AND member_id=$2 AND status='active'`, [b.circleId, b.spenderId], db);
        if (!ok) throw new BadRequestException('Spender is not an active member');
        recipients.push({ id: b.spenderId!, role: 'spender' });
      }
      const { id } = (await one(
        `INSERT INTO thanksgiving_notes (circle_id, sender_id, referral_id, type, business_kind, amount, currency, spent_on, message,
           base_amount, base_currency, fx_rate, fx_date, fx_source)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) RETURNING id`,
        [b.circleId, u.id, b.referralId ?? null, type, b.businessKind, b.amount, b.currency, b.spentOn, b.message,
          baseAmount, fx.to, fx.rate, fx.date, fx.source], db,
      ))!;
      for (const r of recipients)
        await db.query('INSERT INTO note_recipients (note_id, member_id, credit_role) VALUES ($1,$2,$3)', [id, r.id, r.role]);
      if (file) {
        const added = await db.query(
          'INSERT INTO attachments (note_id, object_key, content_type, size) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING',
          [id, b.attachmentKey, file.contentType, file.size],
        );
        if (!added.rowCount) throw new ConflictException('That file is already attached to a note');
      }
      await audit(db, { circleId: b.circleId, actorId: u.id, action: 'note.create', entityType: 'note', entityId: id, detail: { amount: b.amount, currency: b.currency, baseAmount, baseCurrency: fx.to, rate: fx.rate, rateDate: fx.date } });
      await graphEvent(db, 'note', b.circleId, id);
      await notify(db, recipients.map((r) => r.id), 'Thank you!',
        `${u.name} sent you a Thanksgiving note for ${money({ currency: b.currency, amount: b.amount })}${
          b.currency === fx.to ? '' : ` (${money({ currency: fx.to, amount: baseAmount })})`}.`, 'note', id);
      return id;
    });
    return loadOne(id, u.id);
  }

  @Patch(':id')
  async update(@User() u: AuthUser, @Param('id', uuid) id: string, @Body(new Zod(updateNoteSchema)) b: z.output<typeof updateNoteSchema>) {
    const note = await loadOne(id, u.id);
    // A new currency needs a new rate; an edited amount keeps the rate captured when the note was made
    const newFx = b.action === 'edit' && b.currency && b.currency !== note.currency
      ? await quote(b.currency, note.baseCurrency ?? (await requireMember(note.circleId, u.id)).currency)
      : null;
    await tx(async (db) => {
      const current = (await one('SELECT status, amount, currency, base_amount, fx_rate, fx_date, spent_on, message, business_kind FROM thanksgiving_notes WHERE id=$1 FOR UPDATE', [id], db))!;
      if (current.status === 'void') throw new ConflictException('This note is void');
      if (b.action === 'edit') {
        if (note.senderId !== u.id) throw new ForbiddenException('Only the sender can edit');
        if (new Date(note.editableUntil) < new Date()) throw new ConflictException('The editing window has closed');
        // A changed amount must be confirmed again
        const amount = b.amount ?? current.amount;
        const currency = b.currency ?? current.currency;
        if (!fitsCurrency(amount, currency)) throw new BadRequestException(`${currency} amounts cannot have that many decimal places`);
        const changed = amount !== current.amount || currency !== current.currency;
        const rate = newFx?.rate ?? current.fx_rate;
        const baseAmount = rate == null ? null : convert(amount, { from: currency, to: note.baseCurrency!, rate, date: '', source: '' });
        await db.query(
          `UPDATE thanksgiving_notes SET amount=COALESCE($2,amount), spent_on=COALESCE($3,spent_on),
             message=COALESCE(NULLIF($4,''),message), business_kind=COALESCE($5,business_kind),
             status=CASE WHEN $6 THEN 'sent' ELSE status END, dispute_reason=CASE WHEN $6 THEN NULL ELSE dispute_reason END,
             currency=$7, base_amount=$8, fx_rate=COALESCE($9,fx_rate), fx_date=COALESCE($10,fx_date), fx_source=COALESCE($11,fx_source) WHERE id=$1`,
          [id, b.amount ?? null, b.spentOn ?? null, b.message ?? null, b.businessKind ?? null, changed,
            currency, baseAmount, newFx?.rate ?? null, newFx?.date ?? null, newFx?.source ?? null],
        );
        await audit(db, { circleId: note.circleId, actorId: u.id, action: 'note.edit', entityType: 'note', entityId: id, detail: { before: current, after: b } });
        await notify(db, note.recipients.map((r) => r.memberId), 'Note updated', `${u.name} edited a Thanksgiving note.`, 'note', id);
      } else {
        if (!note.recipients.some((r) => r.memberId === u.id && r.creditRole === 'spender'))
          throw new ForbiddenException('Only the spender can confirm or dispute the amount');
        if (current.status !== 'sent') throw new ConflictException('This note was already answered');
        const reason = b.action === 'dispute' ? b.reason : null;
        await db.query('UPDATE thanksgiving_notes SET status=$2, dispute_reason=$3 WHERE id=$1', [id, b.action === 'confirm' ? 'confirmed' : 'disputed', reason]);
        await audit(db, { circleId: note.circleId, actorId: u.id, action: `note.${b.action}`, entityType: 'note', entityId: id, detail: reason ? { reason } : undefined });
        const admins = b.action === 'dispute'
          ? (await query(`SELECT member_id FROM circle_members WHERE circle_id=$1 AND role='admin' AND status='active'`, [note.circleId], db)).map((a) => a.member_id)
          : [];
        await notify(db, [note.senderId, ...admins], b.action === 'confirm' ? 'Amount confirmed' : 'Amount disputed',
          `${u.name} ${b.action === 'confirm' ? 'confirmed' : 'disputed'} the amount on a Thanksgiving note.`, 'note', id);
      }
      await graphEvent(db, 'note', note.circleId, id);
    });
    return loadOne(id, u.id);
  }
}

@Controller('attachments')
@UseGuards(AuthGuard)
export class AttachmentController {
  @Post('upload-url')
  async upload(@User() u: AuthUser, @Body(new Zod(uploadUrlSchema)) b: z.output<typeof uploadUrlSchema>) {
    const objectKey = `bills/${u.id}/${randomUUID()}`;
    return { objectKey, uploadUrl: await signUpload(objectKey, b.contentType, b.size) };
  }

  @Get(':id/url')
  async download(@User() u: AuthUser, @Param('id', uuid) id: string) {
    const a = await one('SELECT note_id, object_key FROM attachments WHERE id=$1', [id]);
    if (!a) throw new NotFoundException('File not found');
    await loadOne(a.note_id, u.id);
    return { url: await signDownload(a.object_key) };
  }
}
