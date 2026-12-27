import {
  BadRequestException, CanActivate, createParamDecorator, ExecutionContext, ForbiddenException,
  Injectable, PipeTransform, UnauthorizedException,
} from '@nestjs/common';
import jwt from 'jsonwebtoken';
import { z } from 'zod';
import { env } from './config';
import { Db, one, pool } from './db';

export interface AuthUser {
  id: string;
  name: string;
  isSystemAdmin: boolean;
}

/** Checks the token and re-reads the account, so a suspension applies at once. */
@Injectable()
export class AuthGuard implements CanActivate {
  async canActivate(ctx: ExecutionContext) {
    const req = ctx.switchToHttp().getRequest();
    const header: string = req.headers.authorization ?? '';
    let id: string;
    try {
      id = (jwt.verify(header.replace(/^Bearer /, ''), env.jwtSecret, { algorithms: ['HS256'] }) as { sub: string }).sub;
    } catch {
      throw new UnauthorizedException('Please sign in');
    }
    const m = await one('SELECT id, name, is_system_admin FROM members WHERE id=$1 AND status=$2', [id, 'active']);
    if (!m) throw new UnauthorizedException('Account is not active');
    req.user = { id: m.id, name: m.name, isSystemAdmin: m.is_system_admin } satisfies AuthUser;
    return true;
  }
}

@Injectable()
export class SystemAdminGuard implements CanActivate {
  canActivate(ctx: ExecutionContext) {
    if (!ctx.switchToHttp().getRequest().user?.isSystemAdmin) throw new ForbiddenException('System admin only');
    return true;
  }
}

export const User = createParamDecorator((_: unknown, ctx: ExecutionContext): AuthUser => ctx.switchToHttp().getRequest().user);

export class Zod<S extends z.ZodType> implements PipeTransform {
  constructor(private schema: S) {}
  transform(value: unknown): z.output<S> {
    const r = this.schema.safeParse(value ?? {});
    if (!r.success)
      throw new BadRequestException({
        message: r.error.issues.map((i) => (i.path.length ? `${i.path.join('.')}: ` : '') + i.message).join('; '),
      });
    return r.data;
  }
}

export const uuid = new Zod(z.uuid());

/** CIR-05: every circle call goes through here; only active members pass. */
export async function requireMember(circleId: string, userId: string, db: Db = pool) {
  const row = await one(
    `SELECT cm.role, c.currency, c.rules, c.name FROM circle_members cm JOIN circles c ON c.id = cm.circle_id
     WHERE cm.circle_id=$1 AND cm.member_id=$2 AND cm.status='active'`,
    [circleId, userId], db,
  );
  if (!row) throw new ForbiddenException('You are not an active member of this circle');
  return row as { role: 'member' | 'admin'; currency: string; rules: import('@rifa/shared').CircleRules; name: string };
}
export async function requireAdmin(circleId: string, userId: string) {
  const m = await requireMember(circleId, userId);
  if (m.role !== 'admin') throw new ForbiddenException('Circle admin only');
  return m;
}
