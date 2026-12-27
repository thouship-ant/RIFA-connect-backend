import Redis from 'ioredis';
import { GetObjectCommand, HeadObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import neo4j from 'neo4j-driver';
import nodemailer from 'nodemailer';
import { env } from './config';

export const redis = new Redis(env.redisUrl, { maxRetriesPerRequest: null });

const s3Client = (endpoint?: string) =>
  new S3Client({
    endpoint,
    region: env.s3.region,
    forcePathStyle: !!endpoint,
    credentials: { accessKeyId: env.s3.accessKeyId, secretAccessKey: env.s3.secretAccessKey },
    requestChecksumCalculation: 'WHEN_REQUIRED',
  });
const s3 = s3Client(env.s3.endpoint);
const s3Public = s3Client(env.s3.publicEndpoint);

/** Short-lived signed links; the bucket is never public. */
export const signUpload = (key: string, contentType: string, size: number) =>
  getSignedUrl(s3Public, new PutObjectCommand({ Bucket: env.s3.bucket, Key: key, ContentType: contentType, ContentLength: size }), {
    expiresIn: 300,
    signableHeaders: new Set(['content-type', 'content-length']),
  });
export const signDownload = (key: string) =>
  getSignedUrl(s3Public, new GetObjectCommand({ Bucket: env.s3.bucket, Key: key }), { expiresIn: 300 });
export const headObject = (key: string) =>
  s3.send(new HeadObjectCommand({ Bucket: env.s3.bucket, Key: key })).catch(() => null);

export const graph = neo4j.driver(env.neo4j.url, neo4j.auth.basic(env.neo4j.user, env.neo4j.password), {
  disableLosslessIntegers: true,
  connectionAcquisitionTimeout: 5000,
  connectionTimeout: 4000,
});

const transport = env.smtpUrl ? nodemailer.createTransport(env.smtpUrl) : null;
export async function sendEmail(to: string, subject: string, text: string) {
  await transport?.sendMail({ from: env.mailFrom, to, subject, text });
}
export async function sendSms(to: string, message: string) {
  if (!env.smsWebhook) {
    if (!env.production) console.log(`[sms] ${to}: ${message}`);
    else console.warn('SMS_WEBHOOK_URL is not set; SMS not sent');
    return;
  }
  const res = await fetch(env.smsWebhook, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ to, message }),
  });
  if (!res.ok) throw new Error(`SMS gateway returned ${res.status}`);
}
