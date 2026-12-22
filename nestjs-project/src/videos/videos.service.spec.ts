import { QueryFailedError } from 'typeorm';
import {
  VideoQueueUnavailableException,
  VideoTooLargeException,
} from '../common/exceptions/domain.exception';
import { VideoStatus } from './video-status.enum';
import { VideosService } from './videos.service';

const MIB = 1024 ** 2;
const GIB = 1024 ** 3;

const config = {
  maxSizeBytes: 10 * GIB,
  uploadPartSizeBytes: 100 * MIB,
  presignTtlSeconds: 3600,
  processAttempts: 3,
  processBackoffMs: 5000,
  workerConcurrency: 1,
};

function uniqueViolation(): QueryFailedError {
  const err = new QueryFailedError('INSERT', [], new Error('dup')) as any;
  err.code = '23505';
  err.detail = 'Key (public_id)=(abc) already exists.';
  return err;
}

function buildService(
  overrides: { videoRepository?: any; storage?: any; queue?: any } = {},
) {
  const row = {
    id: 'vid-1',
    public_id: 'abcdefghijk',
    title: 't',
    status: VideoStatus.DRAFT,
    size_bytes: 10 * GIB,
    part_size_bytes: 100 * MIB,
    storage_key: 'videos/vid-1/original.mp4',
    upload_id: 'up-1',
    duration_seconds: null,
    metadata: null,
    error_message: null,
    thumbnail_key: null,
    created_at: new Date(),
    processed_at: null,
  };
  const videoRepository = {
    insert: jest.fn().mockResolvedValue(undefined),
    update: jest.fn().mockResolvedValue({ affected: 1 }),
    delete: jest.fn().mockResolvedValue(undefined),
    findOne: jest.fn().mockResolvedValue(row),
    findOneByOrFail: jest.fn().mockResolvedValue(row),
    ...overrides.videoRepository,
  };
  const storage = {
    createMultipartUpload: jest.fn().mockResolvedValue('up-1'),
    completeMultipartUpload: jest.fn().mockResolvedValue(undefined),
    headObject: jest.fn().mockResolvedValue({ contentLength: row.size_bytes }),
    deleteObject: jest.fn(),
    ...overrides.storage,
  };
  const queue = { add: jest.fn().mockResolvedValue({}), ...overrides.queue };
  const channels = {
    findByUserId: jest.fn().mockResolvedValue({ id: 'chan-1' }),
  };
  const service = new VideosService(
    videoRepository as any,
    channels as any,
    storage as any,
    queue as any,
    config,
  );
  return { service, videoRepository, storage, queue, row };
}

describe('VideosService', () => {
  describe('createDraft', () => {
    it('plans 103 parts for a 10 GiB file with the default 100 MiB part size', async () => {
      const { service } = buildService();
      const res = await service.createDraft('user-1', {
        filename: 'big.mp4',
        contentType: 'video/mp4',
        sizeBytes: 10 * GIB,
      });
      expect(res.partCount).toBe(103);
    });

    it('rejects files above the configured maximum before touching storage', async () => {
      const { service, storage, videoRepository } = buildService();
      await expect(
        service.createDraft('user-1', {
          filename: 'big.mp4',
          contentType: 'video/mp4',
          sizeBytes: 10 * GIB + 1,
        }),
      ).rejects.toBeInstanceOf(VideoTooLargeException);
      expect(videoRepository.insert).not.toHaveBeenCalled();
      expect(storage.createMultipartUpload).not.toHaveBeenCalled();
    });

    it('regenerates the public id when the unique constraint is violated', async () => {
      const insert = jest
        .fn()
        .mockRejectedValueOnce(uniqueViolation())
        .mockRejectedValueOnce(uniqueViolation())
        .mockResolvedValue(undefined);
      const { service } = buildService({ videoRepository: { insert } });
      await service.createDraft('user-1', {
        filename: 'a.mp4',
        contentType: 'video/mp4',
        sizeBytes: 10,
      });
      expect(insert).toHaveBeenCalledTimes(3);
      const ids = insert.mock.calls.map((c) => c[0].public_id);
      expect(new Set(ids).size).toBe(3);
    });

    it('deletes the draft row when the storage upload cannot be started', async () => {
      const { service, videoRepository } = buildService({
        storage: {
          createMultipartUpload: jest
            .fn()
            .mockRejectedValue(new Error('s3 down')),
        },
      });
      await expect(
        service.createDraft('user-1', {
          filename: 'a.mp4',
          contentType: 'video/mp4',
          sizeBytes: 10,
        }),
      ).rejects.toThrow('s3 down');
      expect(videoRepository.delete).toHaveBeenCalledTimes(1);
    });
  });

  describe('completeUpload', () => {
    it('reverts the video to draft and answers 503 when the enqueue fails', async () => {
      const { service, videoRepository } = buildService({
        queue: { add: jest.fn().mockRejectedValue(new Error('redis down')) },
      });
      await expect(
        service.completeUpload('user-1', 'abcdefghijk', {
          parts: [{ partNumber: 1, etag: '"x"' }],
        }),
      ).rejects.toBeInstanceOf(VideoQueueUnavailableException);

      const updates = videoRepository.update.mock.calls.map((c: any[]) => c[1]);
      expect(updates[0]).toMatchObject({ status: VideoStatus.PROCESSING });
      expect(updates[1]).toMatchObject({ status: VideoStatus.DRAFT });
    });

    it('enqueues one idempotent job with the configured retry policy', async () => {
      const { service, queue } = buildService();
      await service.completeUpload('user-1', 'abcdefghijk', {
        parts: [{ partNumber: 1, etag: '"x"' }],
      });
      expect(queue.add).toHaveBeenCalledWith(
        'process-video',
        { videoId: 'vid-1', storageKey: 'videos/vid-1/original.mp4' },
        expect.objectContaining({
          jobId: 'process-video-vid-1',
          attempts: 3,
          backoff: { type: 'exponential', delay: 5000 },
        }),
      );
    });
  });
});
