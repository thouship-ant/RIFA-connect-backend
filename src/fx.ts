import { BadRequestException, Controller, Get, Query, ServiceUnavailableException, UseGuards } from '@nestjs/common';
import { z } from 'zod';
import { CURRENCIES, FxQuote, roundTo } from '@rifa/shared';
import { query } from './db';
import { redis } from './infra';
import { AuthGuard, Zod } from './common';
import { env } from './config';

/**
 * Rate for one unit of `from` in `to`. Cached for six hours. If the rate service is down, the last
 * known rate is used; its own date is returned, so what gets stored stays truthful.
 * Only the currency code is sent to the service.
 */
export async function quote(from: string, to: string): Promise<FxQuote> {
  if (from === to) return { from, to, rate: 1, date: new Date().toISOString().slice(0, 10), source: 'same currency' };
  const key = `fx:${from}:${to}`;
  const fresh = await redis.get(key);
  if (fresh) return JSON.parse(fresh);
  try {
    const res = await fetch(`${env.fxUrl}/${from}`, { signal: AbortSignal.timeout(8000) });
    const data: any = await res.json();
    const rate = data?.rates?.[to];
    if (!res.ok || data.result !== 'success' || !(rate > 0)) throw new Error(`no ${from} to ${to} rate`);
    const q: FxQuote = {
      from, to, rate, source: new URL(env.fxUrl).hostname,
      date: new Date(data.time_last_update_unix * 1000).toISOString().slice(0, 10),
    };
    await redis.set(key, JSON.stringify(q), 'EX', 6 * 3600);
    await redis.set(`${key}:last`, JSON.stringify(q));
    return q;
  } catch (e) {
    console.warn(`Exchange rate ${from}->${to} failed: ${(e as Error).message}`);
    const last = await redis.get(`${key}:last`);
    if (last) return JSON.parse(last);
    throw new ServiceUnavailableException(`The ${from} to ${to} exchange rate is not available right now. Try again shortly.`);
  }
}

export const convert = (amount: number, q: FxQuote) => roundTo(amount * q.rate, q.to);

/** Converts records saved before currency conversion existed. Safe to run on every start. */
export async function backfillRates() {
  const notes = await query(
    `SELECT n.id, n.amount, n.currency, c.currency AS base FROM thanksgiving_notes n JOIN circles c ON c.id=n.circle_id WHERE n.base_amount IS NULL`,
  );
  for (const n of notes) {
    const q = await quote(n.currency, n.base);
    await query('UPDATE thanksgiving_notes SET base_amount=$2, base_currency=$3, fx_rate=$4, fx_date=$5, fx_source=$6 WHERE id=$1',
      [n.id, convert(n.amount, q), q.to, q.rate, q.date, q.source]);
  }
  const referrals = await query(
    `SELECT r.id, r.expected_value AS amount, r.expected_currency AS currency, c.currency AS base FROM referrals r
     JOIN circles c ON c.id=r.circle_id WHERE r.expected_value IS NOT NULL AND r.expected_base_amount IS NULL`,
  );
  for (const r of referrals) {
    const q = await quote(r.currency, r.base);
    await query('UPDATE referrals SET expected_base_amount=$2, expected_fx_rate=$3, expected_fx_date=$4 WHERE id=$1',
      [r.id, convert(r.amount, q), q.rate, q.date]);
  }
  if (notes.length + referrals.length) console.log(`Converted ${notes.length} notes and ${referrals.length} referrals`);
}

const currency = z.enum(CURRENCIES, { error: () => 'Unsupported currency' });

@Controller('fx')
@UseGuards(AuthGuard)
export class FxController {
  @Get('rate')
  rate(@Query(new Zod(z.object({ from: currency, to: currency }))) q: { from: string; to: string }) {
    if (!q.from || !q.to) throw new BadRequestException('Give from and to');
    return quote(q.from, q.to);
  }
}
