import { decimals } from './money.js';
/**
 * English strings are the keys. To add Arabic, fill `dictionaries.ar` and call setLocale('ar');
 * the web app already uses direction-neutral CSS.
 */
const dictionaries: Record<string, Record<string, string>> = { en: {}, ar: {} };
let locale = 'en';

export const setLocale = (l: string) => { locale = l; };
export const t = (s: string) => dictionaries[locale]?.[s] ?? s;

const labels: Record<string, string> = {
  hotel_stay: 'Hotel stay', service: 'Other service', product: 'Product',
  sent: 'Sent', accepted: 'Accepted', in_progress: 'In progress', closed_won: 'Closed won', closed_lost: 'Closed lost', declined: 'Declined',
  confirmed: 'Confirmed', disputed: 'Disputed', void: 'Void',
};
export const label = (v: string) => t(labels[v] ?? v.charAt(0).toUpperCase() + v.slice(1));
/** INR uses Indian grouping (12,34,567.00); everything else groups in thousands. */
export const money = (m: { currency: string; amount: number }) => {
  const [whole, fraction] = m.amount.toFixed(decimals(m.currency)).split('.');
  const grouped = m.currency === 'INR'
    ? whole!.replace(/\B(?=(?:(\d{2})*\d{3})(?!\d))/g, ',')
    : whole!.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return `${m.currency} ${grouped}${fraction ? `.${fraction}` : ''}`;
};
export const moneyList = (list: { currency: string; amount: number }[]) => (list.length ? list.map(money).join(', ') : '0');

export const rateText = (from: string, to: string, rate: number) => `1 ${from} = ${Number(rate.toPrecision(6))} ${to}`;

/** "INR 25,310.09 at 1 AED = 25.3101 INR (rate of 2026-12-27)", or '' when nothing was converted. */
export const conversionText = (c: { from: string | null; to: string | null; converted: number | null; rate: number | null; date: string | null }) =>
  !c.from || !c.to || c.from === c.to || c.converted == null || c.rate == null
    ? ''
    : `${money({ currency: c.to, amount: c.converted })} at ${rateText(c.from, c.to, c.rate)} (rate of ${c.date})`;
export const noteConversion = (n: { currency: string; baseCurrency: string | null; baseAmount: number | null; fxRate: number | null; fxDate: string | null }) =>
  conversionText({ from: n.currency, to: n.baseCurrency, converted: n.baseAmount, rate: n.fxRate, date: n.fxDate });
export const expectedConversion = (r: { expectedCurrency: string | null; expectedBaseAmount: number | null; expectedFxRate: number | null; expectedFxDate: string | null }, to: string) =>
  conversionText({ from: r.expectedCurrency, to, converted: r.expectedBaseAmount, rate: r.expectedFxRate, date: r.expectedFxDate });
