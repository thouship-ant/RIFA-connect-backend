import { config as load } from 'dotenv';
import path from 'node:path';

export const ROOT = path.resolve(__dirname, '..');
load({ path: path.join(ROOT, '.env'), quiet: true });

const need = (k: string) => {
  const v = process.env[k];
  if (!v) throw new Error(`Missing environment variable ${k}`);
  return v;
};
const production = process.env.NODE_ENV === 'production';

export const env = {
  production,
  port: Number(process.env.PORT ?? 4000),
  databaseUrl: need('DATABASE_URL'),
  redisUrl: need('REDIS_URL'),
  neo4j: { url: need('NEO4J_URL'), user: need('NEO4J_USER'), password: need('NEO4J_PASSWORD') },
  s3: {
    endpoint: process.env.S3_ENDPOINT || undefined,
    publicEndpoint: process.env.S3_PUBLIC_ENDPOINT || process.env.S3_ENDPOINT || undefined,
    region: process.env.S3_REGION ?? 'us-east-1',
    bucket: need('S3_BUCKET'),
    accessKeyId: need('S3_ACCESS_KEY'),
    secretAccessKey: need('S3_SECRET_KEY'),
  },
  jwtSecret: need('JWT_SECRET'),
  webOrigin: (process.env.WEB_ORIGIN ?? 'http://localhost:5173').split(','),
  /** Exchange rates: GET {fxUrl}/{currency} returning { result, rates, time_last_update_unix }. */
  fxUrl: process.env.FX_URL || 'https://open.er-api.com/v6/latest',
  smtpUrl: process.env.SMTP_URL,
  mailFrom: process.env.MAIL_FROM ?? 'RIFA Connect <no-reply@rifa.local>',
  smsWebhook: process.env.SMS_WEBHOOK_URL,
  fcmServiceAccount: process.env.FCM_SERVICE_ACCOUNT,
  /** "mobile-or-email:code" pairs, comma separated. Fixed sign-in codes for testers; ignored in production. */
  testOtps: new Map<string, string>(
    production ? [] : (process.env.TEST_OTP_ACCOUNTS ?? '').split(',').filter(Boolean).map((p) => p.trim().split(':') as [string, string]),
  ),
  otpDevEcho: !production && process.env.OTP_DEV_ECHO === 'true',
};
if (production && (env.jwtSecret.length < 32 || env.jwtSecret.startsWith('change-me')))
  throw new Error('Set a strong JWT_SECRET in production');
