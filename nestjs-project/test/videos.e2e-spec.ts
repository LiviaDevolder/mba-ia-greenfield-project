import { randomBytes } from 'crypto';
import { getQueueToken } from '@nestjs/bullmq';
import type { Queue } from 'bullmq';
import request from 'supertest';
import { cleanAllTables } from '../src/test/create-test-data-source';
import { VIDEO_QUEUE_NAME } from '../src/videos/video-processing.constants';
import { VideoProcessingModule } from '../src/worker/video-processing.module';
import {
  VideosTestApp,
  createVideosTestApp,
  generateMp4,
  registerAndLogin,
  uploadVideo,
  waitForStatus,
} from './helpers/videos-test-app';

/**
 * Full pipeline against the real stack. The queue consumer runs in-process on the
 * isolated test queue (VideoProcessingModule), so the flow is deterministic and
 * does not depend on the `video-worker` container.
 */
describe('Videos pipeline (e2e)', () => {
  let ctx: VideosTestApp;
  let queue: Queue;
  let token: string;
  let baseUrl: string;
  let mp4: Buffer;
  let readyId: string;
  const auth = () => ({ Authorization: `Bearer ${token}` });
  const http = () => request(ctx.app.getHttpServer());

  beforeAll(async () => {
    ctx = await createVideosTestApp([VideoProcessingModule]);
    await ctx.app.listen(0);
    baseUrl = (await ctx.app.getUrl()).replace('[::1]', '127.0.0.1');
    queue = ctx.app.get<Queue>(getQueueToken(VIDEO_QUEUE_NAME));
    await queue.obliterate({ force: true });
    await cleanAllTables(ctx.dataSource);
    token = await registerAndLogin(ctx, 'pipeline@example.com');
    mp4 = await generateMp4(3);

    const uploaded = await uploadVideo(ctx, token, mp4, {
      filename: 'Férias na praia.mp4',
    });
    expect(uploaded.completeStatus).toBe(202);
    readyId = uploaded.publicId;
    await waitForStatus(ctx, readyId, ['ready', 'error']);
  }, 60_000);

  afterAll(async () => {
    await queue.obliterate({ force: true });
    await ctx.app.close();
  });

  describe('processing result', () => {
    it('reflects draft → processing → ready in the database and exposes the result', async () => {
      const res = await http()
        .get(`/videos/${readyId}`)
        .set(auth())
        .expect(200);
      expect(res.body).toMatchObject({
        status: 'ready',
        title: 'Férias na praia',
        errorMessage: null,
        streamUrl: `/videos/${readyId}/stream`,
        downloadUrl: `/videos/${readyId}/download`,
        thumbnailUrl: `/videos/${readyId}/thumbnail`,
      });
      expect(res.body.durationSeconds).toBeGreaterThan(2.5);
      expect(res.body.metadata.video).toMatchObject({
        width: 320,
        height: 240,
      });
      expect(res.body.processedAt).not.toBeNull();
    });
  });

  describe('streaming, download and thumbnail (public, no token)', () => {
    it('serves the whole file with 200 and Accept-Ranges', async () => {
      const res = await fetch(`${baseUrl}/videos/${readyId}/stream`);
      expect(res.status).toBe(200);
      expect(res.headers.get('accept-ranges')).toBe('bytes');
      expect(res.headers.get('content-type')).toBe('video/mp4');
      expect(Number(res.headers.get('content-length'))).toBe(mp4.length);
      expect(Buffer.from(await res.arrayBuffer()).equals(mp4)).toBe(true);
    });

    it('answers 206 with exactly the requested bytes (bounded, open-ended and suffix ranges)', async () => {
      const bounded = await fetch(`${baseUrl}/videos/${readyId}/stream`, {
        headers: { Range: 'bytes=0-99' },
      });
      expect(bounded.status).toBe(206);
      expect(bounded.headers.get('content-range')).toBe(
        `bytes 0-99/${mp4.length}`,
      );
      expect(Number(bounded.headers.get('content-length'))).toBe(100);
      expect(
        Buffer.from(await bounded.arrayBuffer()).equals(mp4.subarray(0, 100)),
      ).toBe(true);

      const open = await fetch(`${baseUrl}/videos/${readyId}/stream`, {
        headers: { Range: 'bytes=1000-' },
      });
      expect(open.status).toBe(206);
      expect(
        Buffer.from(await open.arrayBuffer()).equals(mp4.subarray(1000)),
      ).toBe(true);

      const suffix = await fetch(`${baseUrl}/videos/${readyId}/stream`, {
        headers: { Range: 'bytes=-50' },
      });
      expect(suffix.status).toBe(206);
      expect(
        Buffer.from(await suffix.arrayBuffer()).equals(
          mp4.subarray(mp4.length - 50),
        ),
      ).toBe(true);
    });

    it('answers 416 for a range beyond the end of the file', async () => {
      const res = await fetch(`${baseUrl}/videos/${readyId}/stream`, {
        headers: { Range: `bytes=${mp4.length + 10}-${mp4.length + 20}` },
      });
      expect(res.status).toBe(416);
      expect(res.headers.get('content-range')).toBe(`bytes */${mp4.length}`);
      expect((await res.json()).error).toBe('RANGE_NOT_SATISFIABLE');
    });

    it('answers HEAD with headers only', async () => {
      const res = await fetch(`${baseUrl}/videos/${readyId}/stream`, {
        method: 'HEAD',
      });
      expect(res.status).toBe(200);
      expect(res.headers.get('content-length')).toBe(String(mp4.length));
      expect(res.headers.get('x-content-type-options')).toBe('nosniff');
      expect((await res.arrayBuffer()).byteLength).toBe(0);
    });

    it('downloads the original file as an attachment with the original name', async () => {
      const res = await fetch(`${baseUrl}/videos/${readyId}/download`);
      expect(res.status).toBe(200);
      const disposition = res.headers.get('content-disposition') as string;
      expect(disposition).toMatch(/^attachment;/);
      expect(disposition).toContain(
        "filename*=UTF-8''F%C3%A9rias%20na%20praia.mp4",
      );
      expect(Buffer.from(await res.arrayBuffer()).equals(mp4)).toBe(true);
    });

    it('serves the thumbnail as a JPEG', async () => {
      const res = await fetch(`${baseUrl}/videos/${readyId}/thumbnail`);
      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toBe('image/jpeg');
      const bytes = Buffer.from(await res.arrayBuffer());
      expect(bytes.subarray(0, 2).toString('hex')).toBe('ffd8');
    });

    it('is not rate limited (many range requests in a row)', async () => {
      const results = await Promise.all(
        Array.from({ length: 25 }, () =>
          fetch(`${baseUrl}/videos/${readyId}/stream`, {
            headers: { Range: 'bytes=0-9' },
          }).then(async (r) => {
            await r.arrayBuffer();
            return r.status;
          }),
        ),
      );
      expect(results.every((s) => s === 206)).toBe(true);
    });
  });

  describe('videos that are not ready', () => {
    it('refuses delivery with 409 VIDEO_NOT_READY for draft and processing videos', async () => {
      ctx.throttlerStorage.storage.clear();
      const created = await http()
        .post('/videos')
        .set(auth())
        .send({ filename: 'a.mp4', contentType: 'video/mp4', sizeBytes: 1000 })
        .expect(201);
      const id = created.body.publicId;

      for (const kind of ['stream', 'download', 'thumbnail']) {
        const res = await http().get(`/videos/${id}/${kind}`).expect(409);
        expect(res.body.error).toBe('VIDEO_NOT_READY');
      }
      await ctx.dataSource.query(
        `UPDATE "videos" SET status = 'processing' WHERE public_id = $1`,
        [id],
      );
      await http().get(`/videos/${id}/stream`).expect(409);
    });

    it('returns 404 for an unknown public id', async () => {
      const res = await http().get('/videos/doesnotexist/stream').expect(404);
      expect(res.body.error).toBe('VIDEO_NOT_FOUND');
    });

    it('ends a non-video upload in error, visible to the owner, and refuses delivery', async () => {
      ctx.throttlerStorage.storage.clear();
      const uploaded = await uploadVideo(ctx, token, randomBytes(64 * 1024), {
        filename: 'broken.mp4',
      });
      expect(uploaded.completeStatus).toBe(202);
      expect(
        await waitForStatus(ctx, uploaded.publicId, ['ready', 'error']),
      ).toBe('error');

      const detail = await http()
        .get(`/videos/${uploaded.publicId}`)
        .set(auth())
        .expect(200);
      expect(detail.body.status).toBe('error');
      expect(detail.body.errorMessage).toMatch(/ffprobe failed/);
      expect(detail.body.errorMessage).not.toContain('X-Amz');
      expect(detail.body.streamUrl).toBeNull();
      await http().get(`/videos/${uploaded.publicId}/stream`).expect(409);
    });
  });
});
