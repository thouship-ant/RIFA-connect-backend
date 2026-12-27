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
export const money = (m: { currency: string; amount: number }) =>
  `${m.currency} ${m.amount.toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ',')}`;
export const moneyList = (list: { currency: string; amount: number }[]) => (list.length ? list.map(money).join(', ') : '0');
