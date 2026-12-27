import { Body, Controller, Delete, Get, HttpException, Patch, Post, Req, UnauthorizedException, UseGuards, ConflictException } from '@nestjs/common';
import { createHash, randomInt, timingSafeEqual } from 'node:crypto';
import jwt from 'jsonwebtoken';
import { z } from 'zod';
import { otpRequestSchema, otpVerifySchema, profileSchema, Me, currencyForMobile } from '@rifa/shared';
import { env } from './config';
import { audit, graphEvent, one, query, tx } from './db';
import { redis, sendEmail, sendSms } from './infra';
import { AuthGuard, AuthUser, User, Zod } from './common';
import { notify } from './notify';

const hash = (s: string) => createHash('sha256').update(`${env.jwtSecret}:${s}`).digest();

async function limit(key: string, max: number, seconds: number) {
  const n = await redis.incr(key);
  if (n === 1) await redis.expire(key, seconds);
  if (n > max) throw new HttpException({ message: 'Too many attempts. Try again later.' }, 429);
}

@Controller('auth')
export class AuthController {
  @Post('otp')
  async otp(@Body(new Zod(otpRequestSchema)) { identifier }: { identifier: string }, @Req() req: any) {
    const fixed = env.testOtps.get(identifier);
    if (!fixed) await limit(`rl:otp:${identifier}`, 5, 900);
    await limit(`rl:otp-ip:${req.ip}`, 30, 900);
    const member = await one(`SELECT id FROM members WHERE (mobile=$1 OR email=$1) AND status='active'`, [identifier]);
    // Same answer for unknown accounts, so membership cannot be probed
    if (!member) return {};
    const code = fixed ?? String(randomInt(0, 1_000_000)).padStart(6, '0');
    await redis.set(`otp:${identifier}`, hash(code).toString('hex'), 'EX', 300);
    await redis.del(`otp-tries:${identifier}`);
    const message = `Your RIFA Connect code is ${code}. It expires in 5 minutes.`;
    if (fixed) return env.otpDevEcho ? { devCode: code } : {};
    if (identifier.includes('@')) await sendEmail(identifier, 'Your sign-in code', message).catch((e) => console.error('Email failed', e.message));
    else await sendSms(identifier, message).catch((e) => console.error('SMS failed', e.message));
    return env.otpDevEcho ? { devCode: code } : {};
  }

  @Post('verify')
  async verify(@Body(new Zod(otpVerifySchema)) { identifier, code }: { identifier: string; code: string }, @Req() req: any) {
    await limit(`rl:verify-ip:${req.ip}`, 60, 900);
    await limit(`otp-tries:${identifier}`, 5, 300);
    const stored = await redis.get(`otp:${identifier}`);
    if (!stored || !timingSafeEqual(Buffer.from(stored, 'hex'), hash(code))) throw new UnauthorizedException('Wrong or expired code');
    if (!(await redis.del(`otp:${identifier}`))) throw new UnauthorizedException('Code already used');
    const member = await one(`SELECT id FROM members WHERE (mobile=$1 OR email=$1) AND status='active'`, [identifier]);
    if (!member) throw new UnauthorizedException('Account is not active');
    return { token: jwt.sign({}, env.jwtSecret, { subject: member.id, expiresIn: '30d', algorithm: 'HS256' }) };
  }
}

async function loadMe(id: string): Promise<Me> {
  const m = await one(
    `SELECT id, name, mobile, email, business, category, location, currency, is_system_admin AS "isSystemAdmin" FROM members WHERE id=$1`,
    [id],
  );
  const circles = await query(
    `SELECT c.id AS "circleId", c.name, c.currency, c.rules, cm.role, cm.status FROM circle_members cm
     JOIN circles c ON c.id=cm.circle_id WHERE cm.member_id=$1 AND cm.status <> 'removed' ORDER BY c.name`,
    [id],
  );
  // Until the member picks one, the currency follows their mobile number's country code
  return { ...m, currency: m.currency ?? currencyForMobile(m.mobile), circles };
}

const deviceSchema = z.object({ token: z.string().min(10).max(500) });

@Controller()
@UseGuards(AuthGuard)
export class MeController {
  @Get('me')
  me(@User() u: AuthUser) {
    return loadMe(u.id);
  }

  /** Saving the profile also moves invitations to "pending" so an admin can approve (CIR-01). */
  @Patch('me')
  async update(@User() u: AuthUser, @Body(new Zod(profileSchema)) p: z.output<typeof profileSchema>) {
    await tx(async (db) => {
      try {
        await db.query(
          `UPDATE members SET name=$2, business=$3, category=$4, location=$5,
             mobile=COALESCE($6, mobile), email=COALESCE($7, email), currency=COALESCE($8, currency) WHERE id=$1`,
          [u.id, p.name, p.business || null, p.category || null, p.location || null, p.mobile ?? null, p.email ?? null, p.currency ?? null],
        );
      } catch (e: any) {
        if (e.code === '23505') throw new ConflictException('That mobile or email belongs to another account');
        throw e;
      }
      await audit(db, { actorId: u.id, action: 'profile.update', entityType: 'member', entityId: u.id });
      const joined = await query(
        `UPDATE circle_members SET status='pending' WHERE member_id=$1 AND status='invited' RETURNING circle_id`, [u.id], db,
      );
      for (const { circle_id } of joined) {
        const admins = await query(`SELECT member_id FROM circle_members WHERE circle_id=$1 AND role='admin' AND status='active'`, [circle_id], db);
        await notify(db, admins.map((a) => a.member_id), 'Member waiting for approval', `${p.name} accepted the invitation.`, 'member', u.id);
      }
      const all = await query('SELECT circle_id FROM circle_members WHERE member_id=$1', [u.id], db);
      for (const { circle_id } of all) await graphEvent(db, 'membership', circle_id, u.id);
    });
    return loadMe(u.id);
  }

  @Post('devices')
  async register(@User() u: AuthUser, @Body(new Zod(deviceSchema)) { token }: { token: string }) {
    await query('INSERT INTO device_tokens (token, member_id) VALUES ($1,$2) ON CONFLICT (token) DO UPDATE SET member_id=$2', [token, u.id]);
    return {};
  }

  @Delete('devices')
  async unregister(@User() u: AuthUser, @Body(new Zod(deviceSchema)) { token }: { token: string }) {
    await query('DELETE FROM device_tokens WHERE token=$1 AND member_id=$2', [token, u.id]);
    return {};
  }

  @Get('notifications')
  notifications(@User() u: AuthUser) {
    return query(
      `SELECT id, title, body, entity_type AS "entityType", entity_id AS "entityId", created_at AS "createdAt", read_at AS "readAt"
       FROM notifications WHERE member_id=$1 ORDER BY created_at DESC LIMIT 100`,
      [u.id],
    );
  }

  @Post('notifications/read')
  async read(@User() u: AuthUser) {
    await query('UPDATE notifications SET read_at=now() WHERE member_id=$1 AND read_at IS NULL', [u.id]);
    return {};
  }
}
