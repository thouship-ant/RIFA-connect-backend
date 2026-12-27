import { Currency, DEFAULT_CURRENCY } from './money.js';

export interface Country {
  name: string;
  dial: string;
  /** Default currency for members with this code. Unsupported currencies fall back to INR. */
  currency: Currency;
}

const c = (name: string, dial: string, currency: Currency = DEFAULT_CURRENCY): Country => ({ name, dial, currency });

export const COUNTRIES: Country[] = [
  c('India', '+91'), c('UAE', '+971', 'AED'), c('Saudi Arabia', '+966', 'SAR'), c('Kuwait', '+965', 'KWD'),
  c('Qatar', '+974', 'QAR'), c('Oman', '+968', 'OMR'), c('Bahrain', '+973', 'BHD'), c('USA / Canada', '+1', 'USD'),
  c('United Kingdom', '+44', 'GBP'), c('Australia', '+61', 'AUD'), c('New Zealand', '+64', 'NZD'), c('Singapore', '+65', 'SGD'),
  c('Malaysia', '+60', 'MYR'), c('Germany', '+49', 'EUR'), c('France', '+33', 'EUR'), c('Italy', '+39', 'EUR'), c('Spain', '+34', 'EUR'),
  c('Netherlands', '+31', 'EUR'), c('Ireland', '+353', 'EUR'), c('Switzerland', '+41', 'CHF'), c('Japan', '+81', 'JPY'),
  c('China', '+86', 'CNY'), c('Hong Kong', '+852', 'HKD'), c('South Africa', '+27', 'ZAR'),
  c('Sri Lanka', '+94'), c('Bangladesh', '+880'), c('Nepal', '+977'), c('Pakistan', '+92'), c('Philippines', '+63'),
  c('Indonesia', '+62'), c('Thailand', '+66'), c('Egypt', '+20'), c('Jordan', '+962'), c('Lebanon', '+961'),
  c('Turkey', '+90'), c('Kenya', '+254'), c('Nigeria', '+234'),
];
export const DEFAULT_DIAL = '+91';

/** Longest matching code wins. */
export const countryOf = (mobile: string | null | undefined) =>
  mobile ? [...COUNTRIES].sort((a, b) => b.dial.length - a.dial.length).find((x) => mobile.startsWith(x.dial)) : undefined;
export const currencyForMobile = (mobile: string | null | undefined): Currency => countryOf(mobile)?.currency ?? DEFAULT_CURRENCY;

/** Joins a code and a typed number. A number typed with its own "+" is used as it is. */
export const joinMobile = (dial: string, number: string) => {
  const n = number.replace(/[^\d+]/g, '');
  if (n.startsWith('+')) return n;
  const local = n.replace(/^0+/, '');
  return local ? dial + local : '';
};
