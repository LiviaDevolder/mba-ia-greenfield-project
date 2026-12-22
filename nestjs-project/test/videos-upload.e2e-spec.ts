import { randomBytes } from 'crypto';
import { getQueueToken } from '@nestjs/bullmq';
import type { Queue } from 'bullmq';
import request from 'supertest';
import { cleanAllTables } from '../src/test/create-test-data-source';
import {
  VIDEO_QUEUE_NAME,
  processVideoJobId,
} from '../src/videos/video-processing.constants';
import {
  VideosTestApp,
  createVideosTestApp,
  registerAndLogin,
  uploadVideo,
} from './helpers/videos-test-app';

const MIB = 1024 * 1024;
const GIB = 1024 * MIB;

describe('Videos upload handshake (e2e)', () => {
  let ctx: VideosTestApp;
  let queue: Queue;
  let token: string;
  let otherToken: string;
  const auth = () => ({ Authorization: `Bearer ${token}` });

  beforeAll(async () => {
    ctx = await createVideosTestApp();
    queue = ctx.app.get<Queue>(getQueueToken(VIDEO_QUEUE_NAME));
    await cleanAllTables(ctx.dataSource);
    token = await registerAndLogin(ctx, 'uploader@example.com');
    otherToken = await registerAndLogin(ctx, 'other@example.com');
  });

  afterAll(async () => {
    await queue.obliterate({ force: true });
    await ctx.app.close();
  });

  beforeEach(async () => {
    ctx.throttlerStorage.storage.clear();
    await ctx.dataSource.query('DELETE FROM "videos"');
    await queue.obliterate({ force: true });
  });

  const http = () => request(ctx.app.getHttpServer());

  describe('POST /videos', () => {
    it('pre-registers a draft and returns the multipart plan', async () => {
      const res = await http()
        .post('/videos')
        .set(auth())
        .send({
          filename: 'My Holiday.MP4',
          contentType: 'video/mp4',
          sizeBytes: 12 * MIB,
        })
        .expect(201);

      expect(res.body).toMatchObject({
        status: 'draft',
        title: 'My Holiday',
        sizeBytes: 12 * MIB,
        partSizeBytes: 5 * MIB,
        partCount: 3,
        streamUrl: null,
      });
      expect(res.body.publicId).toMatch(/^[A-Za-z0-9_-]{11}$/);

      const [row] = await ctx.dataSource.query(
        'SELECT status, upload_id, storage_key FROM "videos" WHERE public_id = $1',
        [res.body.publicId],
      );
      expect(row.status).toBe('draft');
      expect(row.upload_id).toBeTruthy();
      expect(row.storage_key).toMatch(/^videos\/[0-9a-f-]{36}\/original\.mp4$/);
    });

    it('accepts exactly 10 GiB and rejects 10 GiB + 1 byte with 413', async () => {
      const ok = await http()
        .post('/videos')
        .set(auth())
        .send({
          filename: 'big.mkv',
          contentType: 'video/x-matroska',
          sizeBytes: 10 * GIB,
        })
        .expect(201);
      expect(ok.body.partCount).toBe(Math.ceil((10 * GIB) / (5 * MIB)));

      const tooBig = await http()
        .post('/videos')
        .set(auth())
        .send({
          filename: 'big.mkv',
          contentType: 'video/x-matroska',
          sizeBytes: 10 * GIB + 1,
        })
        .expect(413);
      expect(tooBig.body.error).toBe('VIDEO_TOO_LARGE');
    });

    it('rejects a non-video content type, a missing size and no token', async () => {
      await http()
        .post('/videos')
        .set(auth())
        .send({ filename: 'a.txt', contentType: 'text/plain', sizeBytes: 10 })
        .expect(400);
      await http()
        .post('/videos')
        .set(auth())
        .send({ filename: 'a.mp4', contentType: 'video/mp4' })
        .expect(400);
      await http()
        .post('/videos')
        .send({ filename: 'a.mp4', contentType: 'video/mp4', sizeBytes: 10 })
        .expect(401);
    });
  });

  describe('ownership', () => {
    it("hides videos from other users and lists only the caller's", async () => {
      const created = await http()
        .post('/videos')
        .set(auth())
        .send({ filename: 'a.mp4', contentType: 'video/mp4', sizeBytes: 1000 })
        .expect(201);
      const id = created.body.publicId;
      const otherAuth = { Authorization: `Bearer ${otherToken}` };

      await http().get(`/videos/${id}`).set(auth()).expect(200);
      const hidden = await http()
        .get(`/videos/${id}`)
        .set(otherAuth)
        .expect(404);
      expect(hidden.body.error).toBe('VIDEO_NOT_FOUND');
      await http()
        .post(`/videos/${id}/upload/parts`)
        .set(otherAuth)
        .send({ partNumbers: [1] })
        .expect(404);

      expect(
        (await http().get('/videos').set(auth()).expect(200)).body,
      ).toHaveLength(1);
      expect(
        (await http().get('/videos').set(otherAuth).expect(200)).body,
      ).toHaveLength(0);
    });
  });

  describe('multipart handshake', () => {
    it('uploads 3 parts straight to storage, completes and enqueues exactly one job', async () => {
      const file = randomBytes(12 * MIB);
      const created = await http()
        .post('/videos')
        .set(auth())
        .send({
          filename: 'clip.mp4',
          contentType: 'video/mp4',
          sizeBytes: file.length,
        })
        .expect(201);
      const id = created.body.publicId;

      const presigned = await http()
        .post(`/videos/${id}/upload/parts`)
        .set(auth())
        .send({ partNumbers: [1, 2, 3] })
        .expect(200);
      expect(presigned.body.parts).toHaveLength(3);

      const parts: { partNumber: number; etag: string }[] = [];
      for (const { partNumber, url } of presigned.body.parts.slice(0, 2)) {
        const res = await fetch(url, {
          method: 'PUT',
          body: new Uint8Array(
            file.subarray((partNumber - 1) * 5 * MIB, partNumber * 5 * MIB),
          ),
        });
        parts.push({ partNumber, etag: res.headers.get('etag') as string });
      }

      // Resume support: the API reports what storage already has.
      const listed = await http()
        .get(`/videos/${id}/upload/parts`)
        .set(auth())
        .expect(200);
      expect(listed.body.parts.map((p: any) => p.partNumber)).toEqual([1, 2]);

      const last = presigned.body.parts[2];
      const lastRes = await fetch(last.url, {
        method: 'PUT',
        body: new Uint8Array(file.subarray(10 * MIB)),
      });
      parts.push({
        partNumber: 3,
        etag: lastRes.headers.get('etag') as string,
      });

      const done = await http()
        .post(`/videos/${id}/upload/complete`)
        .set(auth())
        .send({ parts })
        .expect(202);
      expect(done.body).toEqual({ publicId: id, status: 'processing' });

      const [row] = await ctx.dataSource.query(
        'SELECT id, status, upload_completed_at FROM "videos" WHERE public_id = $1',
        [id],
      );
      expect(row.status).toBe('processing');
      expect(row.upload_completed_at).not.toBeNull();

      const job = await queue.getJob(processVideoJobId(row.id));
      expect(job?.data.videoId).toBe(row.id);
      expect(await queue.getJobCounts('waiting', 'active', 'delayed')).toEqual(
        expect.objectContaining({ waiting: 1 }),
      );

      // A second completion is refused and does not create another job.
      const again = await http()
        .post(`/videos/${id}/upload/complete`)
        .set(auth())
        .send({ parts })
        .expect(409);
      expect(again.body.error).toBe('VIDEO_INVALID_STATE');
      expect((await queue.getJobCounts('waiting')).waiting).toBe(1);
    });

    it('rejects a part number outside the plan', async () => {
      const created = await http()
        .post('/videos')
        .set(auth())
        .send({
          filename: 'a.mp4',
          contentType: 'video/mp4',
          sizeBytes: 6 * MIB,
        })
        .expect(201);
      const res = await http()
        .post(`/videos/${created.body.publicId}/upload/parts`)
        .set(auth())
        .send({ partNumbers: [3] })
        .expect(400);
      expect(res.body.error).toBe('INVALID_PART_NUMBER');
    });

    it('keeps the video in draft when completion uses a wrong ETag', async () => {
      const created = await http()
        .post('/videos')
        .set(auth())
        .send({
          filename: 'a.mp4',
          contentType: 'video/mp4',
          sizeBytes: 1 * MIB,
        })
        .expect(201);
      const id = created.body.publicId;
      const presigned = await http()
        .post(`/videos/${id}/upload/parts`)
        .set(auth())
        .send({ partNumbers: [1] });
      await fetch(presigned.body.parts[0].url, {
        method: 'PUT',
        body: new Uint8Array(randomBytes(1 * MIB)),
      });

      const res = await http()
        .post(`/videos/${id}/upload/complete`)
        .set(auth())
        .send({ parts: [{ partNumber: 1, etag: '"deadbeef"' }] })
        .expect(409);
      expect(res.body.error).toBe('VIDEO_UPLOAD_INCOMPLETE');
      const [row] = await ctx.dataSource.query(
        'SELECT status FROM "videos" WHERE public_id = $1',
        [id],
      );
      expect(row.status).toBe('draft');
      expect((await queue.getJobCounts('waiting')).waiting).toBe(0);
    });

    it('rejects at the storage a part whose size differs from the signed one', async () => {
      const created = await http()
        .post('/videos')
        .set(auth())
        .send({
          filename: 'a.mp4',
          contentType: 'video/mp4',
          sizeBytes: 2 * MIB,
        })
        .expect(201);
      const id = created.body.publicId;
      const presigned = await http()
        .post(`/videos/${id}/upload/parts`)
        .set(auth())
        .send({ partNumbers: [1] });
      // ContentLength is part of the signature: 1 MiB instead of the planned 2 MiB.
      const wrong = await fetch(presigned.body.parts[0].url, {
        method: 'PUT',
        body: new Uint8Array(randomBytes(1 * MIB)),
      });
      expect(wrong.ok).toBe(false);

      const res = await http()
        .post(`/videos/${id}/upload/complete`)
        .set(auth())
        .send({ parts: [{ partNumber: 1, etag: '"deadbeef"' }] });
      expect(res.status).toBeGreaterThanOrEqual(400);
      expect((await queue.getJobCounts('waiting')).waiting).toBe(0);
    });


    it('aborts a draft upload, and refuses to abort once processing', async () => {
      const created = await http()
        .post('/videos')
        .set(auth())
        .send({ filename: 'a.mp4', contentType: 'video/mp4', sizeBytes: 1000 })
        .expect(201);
      await http()
        .delete(`/videos/${created.body.publicId}/upload`)
        .set(auth())
        .expect(204);
      await http()
        .get(`/videos/${created.body.publicId}`)
        .set(auth())
        .expect(404);

      const uploaded = await uploadVideo(ctx, token, randomBytes(1 * MIB));
      expect(uploaded.completeStatus).toBe(202);
      const res = await http()
        .delete(`/videos/${uploaded.publicId}/upload`)
        .set(auth())
        .expect(409);
      expect(res.body.error).toBe('VIDEO_INVALID_STATE');
    });
  });
});
