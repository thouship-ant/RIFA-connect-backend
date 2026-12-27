import 'reflect-metadata';
import { Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { env } from './config';
import { migrate, one } from './db';
import { AuthGuard, SystemAdminGuard } from './common';
import { AuthController, MeController } from './auth';
import { CircleController, ContactController, SystemAdminController } from './circles';
import { ReferralController } from './referrals';
import { AttachmentController, NoteController } from './notes';
import { ReportController } from './reports';
import { backfillRates, FxController } from './fx';
import { startRealtime } from './realtime';
import { Controller, Get } from '@nestjs/common';

@Controller('health')
class HealthController {
  @Get()
  async health() {
    await one('SELECT 1');
    return { ok: true };
  }
}

@Module({
  controllers: [
    HealthController, AuthController, MeController, CircleController, ContactController, SystemAdminController,
    ReferralController, FxController, NoteController, AttachmentController, ReportController,
  ],
  providers: [AuthGuard, SystemAdminGuard],
})
class AppModule {}

async function main() {
  await migrate();
  const app = await NestFactory.create<NestExpressApplication>(AppModule, { logger: ['error', 'warn', 'log'] });
  app.enableCors({ origin: env.webOrigin });
  // Behind a TLS-terminating proxy in production; needed for per-client rate limits
  if (env.production) app.set('trust proxy', 1);
  app.disable('x-powered-by');
  app.enableShutdownHooks();
  // Demo mode returns sign-in codes, so keep it off the network unless HOST says otherwise
  await app.listen(env.port, process.env.HOST ?? (env.otpDevEcho ? '127.0.0.1' : '0.0.0.0'));
  startRealtime(app.getHttpServer());
  console.log(`API listening on http://localhost:${env.port}`);
  backfillRates().catch((e) => console.warn(`Currency backfill will retry on next start: ${e.message}`));
}
void main();
