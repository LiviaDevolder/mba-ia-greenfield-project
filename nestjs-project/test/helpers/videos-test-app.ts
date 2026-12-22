import { execFile } from 'child_process';
import { mkdtemp, readFile, rm } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { promisify } from 'util';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { ThrottlerStorage, ThrottlerStorageService } from '@nestjs/throttler';
import request from 'supertest';
import { App } from 'supertest/types';
import { DataSource } from 'typeorm';
import { AppModule } from '../../src/app.module';
import { DomainExceptionFilter } from '../../src/common/filters/domain-exception.filter';
import { ValidationExceptionFilter } from '../../src/common/filters/validation-exception.filter';

const execFileAsync = promisify(execFile);

export interface VideosTestApp {
  app: INestApplication<App>;
  dataSource: DataSource;
  throttlerStorage: ThrottlerStorageService;
}

/** Boots the real AppModule (real PostgreSQL, MinIO and Redis) like main.ts does. */
export async function createVideosTestApp(
  extraProviders: any[] = [],
): Promise<VideosTestApp> {
  const moduleFixture = await Test.createTestingModule({
    imports: [AppModule],
    providers: extraProviders,
  }).compile();
  const app = moduleFixture.createNestApplication<INestApplication<App>>();
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
    }),
  );
  app.useGlobalFilters(
    new DomainExceptionFilter(),
    new ValidationExceptionFilter(),
  );
  await app.init();
  return {
    app,
    dataSource: moduleFixture.get(DataSource),
    throttlerStorage:
      moduleFixture.get<ThrottlerStorageService>(ThrottlerStorage),
  };
}

/** Registers a user, confirms the e-mail directly in the DB and logs in. */
export async function registerAndLogin(
  { app, dataSource }: VideosTestApp,
  email: string,
  password = 'password123',
): Promise<string> {
  await request(app.getHttpServer())
    .post('/auth/register')
    .send({ email, password })
    .expect(201);
  await dataSource.query(
    'UPDATE "users" SET is_confirmed = true WHERE email = $1',
    [email],
  );
  const res = await request(app.getHttpServer())
    .post('/auth/login')
    .send({ email, password })
    .expect(200);
  return res.body.access_token as string;
}

/** Generates a real small MP4 (testsrc video + sine audio) with the container's FFmpeg. */
export async function generateMp4(seconds = 3): Promise<Buffer> {
  const dir = await mkdtemp(join(tmpdir(), 'streamtube-test-'));
  const file = join(dir, 'sample.mp4');
  try {
    await execFileAsync('ffmpeg', [
      '-v',
      'error',
      '-y',
      '-f',
      'lavfi',
      '-i',
      `testsrc=size=320x240:rate=25:duration=${seconds}`,
      '-f',
      'lavfi',
      '-i',
      `sine=frequency=440:duration=${seconds}`,
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
      '-shortest',
      '-movflags',
      '+faststart',
      file,
    ]);
    return await readFile(file);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export interface UploadedVideo {
  publicId: string;
  status: string;
  partCount: number;
}

/**
 * Drives the whole client side of the multipart handshake: create → presign →
 * PUT every part straight to storage → complete.
 */
export async function uploadVideo(
  { app }: VideosTestApp,
  token: string,
  body: Buffer,
  opts: { filename?: string; contentType?: string } = {},
): Promise<UploadedVideo & { completeStatus: number }> {
  const auth = { Authorization: `Bearer ${token}` };
  const created = await request(app.getHttpServer())
    .post('/videos')
    .set(auth)
    .send({
      filename: opts.filename ?? 'sample.mp4',
      contentType: opts.contentType ?? 'video/mp4',
      sizeBytes: body.length,
    })
    .expect(201);
  const { publicId, partSizeBytes, partCount } = created.body;

  const partNumbers = Array.from({ length: partCount }, (_, i) => i + 1);
  const presigned = await request(app.getHttpServer())
    .post(`/videos/${publicId}/upload/parts`)
    .set(auth)
    .send({ partNumbers })
    .expect(200);

  const parts: { partNumber: number; etag: string }[] = [];
  for (const { partNumber, url } of presigned.body.parts) {
    const slice = body.subarray(
      (partNumber - 1) * partSizeBytes,
      partNumber * partSizeBytes,
    );
    const res = await fetch(url, {
      method: 'PUT',
      body: new Uint8Array(slice),
    });
    if (res.status !== 200)
      throw new Error(`part ${partNumber} -> ${res.status}`);
    parts.push({ partNumber, etag: res.headers.get('etag') as string });
  }

  const completed = await request(app.getHttpServer())
    .post(`/videos/${publicId}/upload/complete`)
    .set(auth)
    .send({ parts });
  return {
    publicId,
    status: completed.body.status,
    partCount,
    completeStatus: completed.status,
  };
}

export async function waitForStatus(
  { dataSource }: VideosTestApp,
  publicId: string,
  statuses: string[],
  timeoutMs = 30_000,
): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const rows = await dataSource.query(
      'SELECT status FROM "videos" WHERE public_id = $1',
      [publicId],
    );
    const status = rows[0]?.status as string | undefined;
    if (status && statuses.includes(status)) return status;
    if (Date.now() > deadline) {
      throw new Error(`video ${publicId} stuck in "${status}"`);
    }
    await new Promise((r) => setTimeout(r, 250));
  }
}
