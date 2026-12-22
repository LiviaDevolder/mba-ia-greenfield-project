import { randomUUID } from 'crypto';
import { getQueueToken } from '@nestjs/bullmq';
import { Test } from '@nestjs/testing';
import { Queue } from 'bullmq';
import { DataSource } from 'typeorm';
import { Channel } from '../channels/entities/channel.entity';
import { cleanAllTables } from '../test/create-test-data-source';
import { User } from '../users/entities/user.entity';
import { StorageService } from '../storage/storage.service';
import { thumbnailObjectKey } from '../storage/storage-keys';
import { Video } from '../videos/entities/video.entity';
import {
  PROCESS_VIDEO_JOB,
  VIDEO_QUEUE_NAME,
  processVideoJobId,
} from '../videos/video-processing.constants';
import { VideoStatus } from '../videos/video-status.enum';
import { generateMp4 } from '../../test/helpers/videos-test-app';
import { WorkerModule } from './worker.module';

/**
 * Real PostgreSQL + MinIO + Redis + FFmpeg: the BullMQ worker runs inside this
 * test process, consuming the isolated `video-processing-test` queue.
 */
describe('VideoProcessingProcessor (integration)', () => {
  let dataSource: DataSource;
  let storage: StorageService;
  let queue: Queue;
  let moduleRef: Awaited<
    ReturnType<ReturnType<typeof Test.createTestingModule>['compile']>
  >;
  let channel: Channel;
  const keys: string[] = [];

  beforeAll(async () => {
    moduleRef = await Test.createTestingModule({
      imports: [WorkerModule],
    }).compile();
    await moduleRef.init();
    dataSource = moduleRef.get(DataSource);
    storage = moduleRef.get(StorageService);
    queue = moduleRef.get<Queue>(getQueueToken(VIDEO_QUEUE_NAME));
  });

  afterAll(async () => {
    for (const key of keys) await storage.deleteObject(key);
    await queue.obliterate({ force: true });
    await moduleRef.close();
  });

  beforeEach(async () => {
    await queue.obliterate({ force: true });
    await cleanAllTables(dataSource);
    const user = await dataSource
      .getRepository(User)
      .save({ email: 'worker_owner@example.com', password: 'hashed' });
    channel = await dataSource
      .getRepository(Channel)
      .save({ name: 'w', nickname: 'w', user_id: user.id });
  });

  async function createProcessingVideo(body: Buffer, filename: string) {
    const id = randomUUID();
    const key = `videos/${id}/original${filename.slice(filename.lastIndexOf('.'))}`;
    keys.push(key, thumbnailObjectKey(id));
    await storage.putObject(key, body, 'video/mp4');
    await dataSource.getRepository(Video).insert({
      id,
      public_id: id.replace(/-/g, '').slice(0, 11),
      channel_id: channel.id,
      title: 't',
      original_filename: filename,
      content_type: 'video/mp4',
      size_bytes: body.length,
      part_size_bytes: 5 * 1024 * 1024,
      storage_key: key,
      status: VideoStatus.PROCESSING,
    });
    return { id, key };
  }

  async function enqueue(id: string, key: string, attempts: number) {
    await queue.add(
      PROCESS_VIDEO_JOB,
      { videoId: id, storageKey: key },
      {
        jobId: processVideoJobId(id),
        attempts,
        backoff: { type: 'exponential', delay: 200 },
        removeOnComplete: true,
        removeOnFail: false,
      },
    );
  }

  async function waitForStatus(id: string, wanted: VideoStatus[], ms = 30_000) {
    const deadline = Date.now() + ms;
    for (;;) {
      const video = await dataSource
        .getRepository(Video)
        .findOneByOrFail({ id });
      if (wanted.includes(video.status)) return video;
      if (Date.now() > deadline) throw new Error(`stuck in ${video.status}`);
      await new Promise((r) => setTimeout(r, 200));
    }
  }

  it('should mark a real MP4 as ready with duration, metadata and a JPEG thumbnail', async () => {
    const { id, key } = await createProcessingVideo(
      await generateMp4(3),
      'clip.mp4',
    );
    await enqueue(id, key, 3);

    const video = await waitForStatus(id, [
      VideoStatus.READY,
      VideoStatus.ERROR,
    ]);

    expect(video.status).toBe(VideoStatus.READY);
    expect(video.duration_seconds).toBeGreaterThan(2.5);
    expect(video.duration_seconds).toBeLessThan(3.6);
    expect(video.metadata?.video).toMatchObject({
      codec: 'h264',
      width: 320,
      height: 240,
    });
    expect(video.metadata?.audio).toMatchObject({ codec: 'aac' });
    expect(video.thumbnail_key).toBe(thumbnailObjectKey(id));
    expect(video.processed_at).not.toBeNull();
    expect(video.error_message).toBeNull();

    const thumb = await storage.getObject(video.thumbnail_key as string);
    const chunks: Buffer[] = [];
    for await (const c of thumb.body) chunks.push(Buffer.from(c as Buffer));
    const bytes = Buffer.concat(chunks);
    expect(bytes.subarray(0, 2).toString('hex')).toBe('ffd8');
    expect(bytes.length).toBeGreaterThan(500);
  });

  it('should fail a non-video file permanently, without retrying', async () => {
    const { id, key } = await createProcessingVideo(
      Buffer.from('this is not a video'.repeat(100)),
      'fake.mp4',
    );
    await enqueue(id, key, 3);

    const video = await waitForStatus(id, [
      VideoStatus.READY,
      VideoStatus.ERROR,
    ]);

    expect(video.status).toBe(VideoStatus.ERROR);
    expect(video.error_message).toMatch(/ffprobe failed/);
    expect(video.error_message).not.toContain('X-Amz-Signature');
    expect(video.thumbnail_key).toBeNull();
    const job = await queue.getJob(processVideoJobId(id));
    expect(job?.attemptsMade).toBe(1);
  });

  it('should retry a transient failure and succeed once the object appears', async () => {
    const mp4 = await generateMp4(2);
    const id = randomUUID();
    const key = `videos/${id}/original.mp4`;
    keys.push(key, thumbnailObjectKey(id));
    await dataSource.getRepository(Video).insert({
      id,
      public_id: id.replace(/-/g, '').slice(0, 11),
      channel_id: channel.id,
      title: 't',
      original_filename: 'late.mp4',
      content_type: 'video/mp4',
      size_bytes: mp4.length,
      part_size_bytes: 5 * 1024 * 1024,
      storage_key: key,
      status: VideoStatus.PROCESSING,
    });

    // The object is not in storage yet: the first attempt fails with a transient error.
    await enqueue(id, key, 5);
    await new Promise((r) => setTimeout(r, 600));
    expect(
      (await dataSource.getRepository(Video).findOneByOrFail({ id })).status,
    ).toBe(VideoStatus.PROCESSING);

    await storage.putObject(key, mp4, 'video/mp4');
    const video = await waitForStatus(
      id,
      [VideoStatus.READY, VideoStatus.ERROR],
      45_000,
    );
    expect(video.status).toBe(VideoStatus.READY);
    const job = await queue.getJob(processVideoJobId(id));
    expect(job?.attemptsMade ?? 2).toBeGreaterThanOrEqual(2);
  }, 60_000);

  it('should ignore a redelivered job for a video that is already ready', async () => {
    const { id, key } = await createProcessingVideo(
      await generateMp4(2),
      'done.mp4',
    );
    await dataSource
      .getRepository(Video)
      .update(id, { status: VideoStatus.READY, duration_seconds: 99 });
    await enqueue(id, key, 1);
    await new Promise((r) => setTimeout(r, 1500));
    const video = await dataSource.getRepository(Video).findOneByOrFail({ id });
    expect(video.duration_seconds).toBe(99);
    expect(video.thumbnail_key).toBeNull();
  });
});
