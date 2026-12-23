import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { AppModule } from './app.module';
import { trustProxyHops } from './common/client-ip';

async function bootstrap(): Promise<void> {
  const app = await NestFactory.create<NestExpressApplication>(AppModule);
  // Atras do rewrite do Next/reverse proxy, TRUST_PROXY=<hops> faz o IP
  // (aceite do portal, rate limit) ser o do cliente; sem ele, X-Forwarded-For
  // e ignorado e vale o socket (ver common/client-ip.ts).
  const hops = trustProxyHops();
  if (hops > 0) app.set('trust proxy', hops);
  await app.listen(process.env.PORT ?? 3001);
}

void bootstrap();
