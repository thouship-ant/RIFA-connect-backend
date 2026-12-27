/** Currencies a member can enter amounts in. Totals are converted to the circle's currency (INR by default). */
export const CURRENCY_NAMES = {
  INR: 'Indian Rupee', USD: 'US Dollar', AED: 'UAE Dirham', SAR: 'Saudi Riyal', KWD: 'Kuwaiti Dinar', QAR: 'Qatari Riyal',
  OMR: 'Omani Rial', BHD: 'Bahraini Dinar', AUD: 'Australian Dollar', CAD: 'Canadian Dollar', GBP: 'British Pound', EUR: 'Euro',
  SGD: 'Singapore Dollar', MYR: 'Malaysian Ringgit', NZD: 'New Zealand Dollar', CHF: 'Swiss Franc', JPY: 'Japanese Yen',
  CNY: 'Chinese Yuan', HKD: 'Hong Kong Dollar', ZAR: 'South African Rand',
} as const;
export type Currency = keyof typeof CURRENCY_NAMES;
export const CURRENCIES = Object.keys(CURRENCY_NAMES) as [Currency, ...Currency[]];
export const DEFAULT_CURRENCY: Currency = 'INR';

export const decimals = (currency: string) => (['KWD', 'OMR', 'BHD'].includes(currency) ? 3 : currency === 'JPY' ? 0 : 2);
export const roundTo = (amount: number, currency: string) => Number(`${Math.round(Number(`${amount}e${decimals(currency)}`))}e-${decimals(currency)}`);
/** True when the amount has no more decimal places than the currency uses. */
export const fitsCurrency = (amount: number, currency: string) => Math.abs(roundTo(amount, currency) - amount) < 1e-9;

export interface FxQuote {
  from: string;
  to: string;
  /** One unit of `from` is worth this many units of `to`. */
  rate: number;
  /** The day the rate was published, YYYY-MM-DD. */
  date: string;
  source: string;
}
