import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { AppModule } from './app.module';
import { trustProxyHops } from './common/client-ip';

async function bootstrap(): Promise<void> {
  // rawBody: o webhook Pix (F11) valida HMAC sobre o corpo cru recebido.
  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    rawBody: true,
  });
  // Atras do rewrite do Next/reverse proxy, TRUST_PROXY=<hops> faz o IP
  // (aceite do portal, rate limit) ser o do cliente; sem ele, X-Forwarded-For
  // e ignorado e vale o socket (ver common/client-ip.ts).
  const hops = trustProxyHops();
  if (hops > 0) app.set('trust proxy', hops);
  // Foto inline da abertura de OS no portal (F11) passa do default de 100kb.
  app.useBodyParser('json', { limit: '2mb' });
  await app.listen(process.env.PORT ?? 3001);
}

void bootstrap();
