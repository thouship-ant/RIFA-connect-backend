import { Controller, ForbiddenException, Get, Query, Res, UseGuards } from '@nestjs/common';
import ExcelJS from 'exceljs';
import PDFDocument from 'pdfkit';
import { z } from 'zod';
import { label, moneyList, REFERRAL_TYPES, ReportSummary, Dashboard } from '@rifa/shared';
import { one, query } from './db';
import { AuthGuard, AuthUser, requireMember, User, Zod } from './common';

const filterSchema = z.object({
  circleId: z.uuid(),
  from: z.iso.date().optional(),
  to: z.iso.date().optional(),
  type: z.enum(REFERRAL_TYPES).optional(),
  scope: z.enum(['mine', 'circle']).default('mine'),
});
type Filter = z.output<typeof filterSchema>;

/** Circle scope returns totals only (TG-08), so any admin can safely see it. */
async function summary(f: Filter, userId: string): Promise<ReportSummary> {
  const me = await requireMember(f.circleId, userId);
  if (f.scope === 'circle' && me.role !== 'admin') throw new ForbiddenException('Circle reports are for circle admins');
  const who = f.scope === 'circle' ? null : userId;
  const p = [f.circleId, who, f.from ?? null, f.to ?? null, f.type ?? null];
  const referralWhere = `r.circle_id=$1 AND ($2::uuid IS NULL OR r.referrer_id=$2 OR r.receiver_id=$2)
    AND ($3::date IS NULL OR r.created_at >= $3::date) AND ($4::date IS NULL OR r.created_at < $4::date + 1)
    AND ($5::text IS NULL OR r.type=$5)`;
  const noteWhere = `n.circle_id=$1 AND n.status IN ('sent','confirmed')
    AND ($3::date IS NULL OR n.spent_on >= $3::date) AND ($4::date IS NULL OR n.spent_on <= $4::date)
    AND ($5::text IS NULL OR n.type=$5)`;
  /** EXISTS counts each note once, even when one member holds both credit roles. */
  const credited = (role: string) => `SELECT n.currency, sum(n.amount) AS amount FROM thanksgiving_notes n
    WHERE ${noteWhere} AND EXISTS (SELECT 1 FROM note_recipients x WHERE x.note_id=n.id AND x.credit_role='${role}'
      AND ($2::uuid IS NULL OR x.member_id=$2)) GROUP BY n.currency ORDER BY n.currency`;

  const totals = (await one(
    `SELECT count(*) FILTER (WHERE $2::uuid IS NULL OR r.referrer_id=$2)::int AS given,
       count(*) FILTER (WHERE $2::uuid IS NULL OR r.receiver_id=$2)::int AS received,
       count(*) FILTER (WHERE r.status='closed_won')::int AS won, count(*)::int AS total
     FROM referrals r WHERE ${referralWhere}`, p,
  ))!;
  const byMonth = await query(
    `SELECT to_char(r.created_at, 'YYYY-MM') AS month,
       count(*) FILTER (WHERE $2::uuid IS NULL OR r.referrer_id=$2)::int AS given,
       count(*) FILTER (WHERE $2::uuid IS NULL OR r.receiver_id=$2)::int AS received,
       count(*) FILTER (WHERE r.status='closed_won')::int AS won
     FROM referrals r WHERE ${referralWhere} GROUP BY 1 ORDER BY 1`, p,
  );
  const sent = (await one(
    `SELECT count(*)::int AS n FROM thanksgiving_notes n WHERE ${noteWhere} AND ($2::uuid IS NULL OR n.sender_id=$2)`, p,
  ))!;
  return {
    referralsGiven: totals.given,
    referralsReceived: totals.received,
    referralsWon: totals.won,
    conversionRate: totals.total ? totals.won / totals.total : 0,
    businessGenerated: await query(credited('referrer'), p),
    amountSpent: await query(credited('spender'), p),
    notesSent: sent.n,
    byMonth,
  };
}

const rows = (s: ReportSummary): [string, string | number][] => [
  ['Referrals given', s.referralsGiven],
  ['Referrals received', s.referralsReceived],
  ['Closed won', s.referralsWon],
  ['Conversion rate', `${(s.conversionRate * 100).toFixed(1)}%`],
  ['Business value generated', moneyList(s.businessGenerated)],
  ['Amount spent in the circle', moneyList(s.amountSpent)],
  ['Thanksgiving notes sent', s.notesSent],
];

@Controller('reports')
@UseGuards(AuthGuard)
export class ReportController {
  @Get('summary')
  summary(@User() u: AuthUser, @Query(new Zod(filterSchema)) f: Filter) {
    return summary(f, u.id);
  }

  @Get('dashboard')
  async dashboard(@User() u: AuthUser, @Query(new Zod(filterSchema)) f: Filter): Promise<Dashboard> {
    const base = await summary({ circleId: f.circleId, scope: 'mine' }, u.id);
    const me = await requireMember(f.circleId, u.id);
    const pending = await query(
      `SELECT 'respond' AS kind, r.id, 'Answer the referral from ' || m.name AS label FROM referrals r
         JOIN members m ON m.id=r.referrer_id WHERE r.circle_id=$1 AND r.receiver_id=$2 AND r.status='sent'
       UNION ALL
       SELECT 'send_note', r.id, 'Send a Thanksgiving note to ' || m.name FROM referrals r
         JOIN members m ON m.id=r.referrer_id WHERE r.circle_id=$1 AND r.receiver_id=$2 AND r.status='closed_won'
         AND NOT EXISTS (SELECT 1 FROM thanksgiving_notes n WHERE n.referral_id=r.id)
       UNION ALL
       SELECT 'confirm_note', n.id, 'Confirm the amount from ' || m.name FROM thanksgiving_notes n
         JOIN members m ON m.id=n.sender_id JOIN note_recipients x ON x.note_id=n.id
         WHERE n.circle_id=$1 AND x.member_id=$2 AND x.credit_role='spender' AND n.status='sent'
       UNION ALL
       SELECT 'approve_member', m.id, 'Approve ' || m.name FROM circle_members cm JOIN members m ON m.id=cm.member_id
         WHERE $3 AND cm.circle_id=$1 AND cm.status='pending'
       UNION ALL
       SELECT 'dispute', n.id, 'Resolve a disputed note from ' || m.name FROM thanksgiving_notes n
         JOIN members m ON m.id=n.sender_id WHERE $3 AND n.circle_id=$1 AND n.status='disputed'`,
      [f.circleId, u.id, me.role === 'admin'],
    );
    const unread = (await one('SELECT count(*)::int AS n FROM notifications WHERE member_id=$1 AND read_at IS NULL', [u.id]))!;
    return { ...base, pending, unreadNotifications: unread.n };
  }

  @Get('export')
  async export(@User() u: AuthUser, @Query(new Zod(filterSchema.extend({ format: z.enum(['xlsx', 'pdf']) }))) f: Filter & { format: 'xlsx' | 'pdf' }, @Res() res: any) {
    const s = await summary(f, u.id);
    const subtitle = [
      f.scope === 'circle' ? 'Circle totals' : u.name,
      `Period: ${f.from ?? 'start'} to ${f.to ?? 'today'}`,
      `Type: ${f.type ? label(f.type) : 'All'}`,
    ].join(' | ');
    res.setHeader('Content-Disposition', `attachment; filename="rifa-report.${f.format}"`);
    if (f.format === 'xlsx') {
      const book = new ExcelJS.Workbook();
      const sheet = book.addWorksheet('Summary');
      sheet.addRows([['RIFA Connect report'], [subtitle], [], ['Measure', 'Value'], ...rows(s)]);
      sheet.getColumn(1).width = 32;
      sheet.getColumn(2).width = 28;
      const months = book.addWorksheet('By month');
      months.addRows([['Month', 'Given', 'Received', 'Won'], ...s.byMonth.map((m) => [m.month, m.given, m.received, m.won])]);
      res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      res.end(Buffer.from(await book.xlsx.writeBuffer()));
    } else {
      res.setHeader('Content-Type', 'application/pdf');
      const doc = new PDFDocument({ margin: 50 });
      doc.pipe(res);
      doc.fontSize(18).text('RIFA Connect report').fontSize(10).text(subtitle).moveDown();
      doc.fontSize(12);
      for (const [k, v] of rows(s)) doc.text(`${k}: ${v}`);
      doc.moveDown().text('By month');
      for (const m of s.byMonth) doc.text(`${m.month}: given ${m.given}, received ${m.received}, won ${m.won}`);
      doc.end();
    }
  }
}
