import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { WorkerModule } from './worker.module';

async function bootstrap() {
  const app = await NestFactory.createApplicationContext(WorkerModule);
  // Lets BullMQ finish/close the active job on SIGTERM (docker stop).
  app.enableShutdownHooks();
  new Logger('VideoWorker').log('Video worker started, waiting for jobs');
}
void bootstrap();
