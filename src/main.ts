import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';
import { configureHttpApp } from './http-setup';

async function bootstrap() {
  const app = await NestFactory.create(AppModule, { rawBody: true });
  configureHttpApp(app);
  await app.listen(process.env.PORT || 3001);
}
bootstrap();
