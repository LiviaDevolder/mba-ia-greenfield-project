import { Inject, Logger } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import { OnWorkerEvent, Processor, WorkerHost } from '@nestjs/bullmq';
import { InjectRepository } from '@nestjs/typeorm';
import type { Job } from 'bullmq';
import { Repository } from 'typeorm';
import type { QueryDeepPartialEntity } from 'typeorm/query-builder/QueryPartialEntity';
import videoConfig from '../config/video.config';
import { StorageService } from '../storage/storage.service';
import { thumbnailObjectKey } from '../storage/storage-keys';
import { Video } from '../videos/entities/video.entity';
import {
  ProcessVideoJobData,
  VIDEO_QUEUE_NAME,
} from '../videos/video-processing.constants';
import { VideoStatus } from '../videos/video-status.enum';
import { MediaService, redactUrls } from './media.service';
import { thumbnailTimestamp } from './probe-parser';

const MAX_ERROR_MESSAGE_LENGTH = 500;
// A multi-GB probe plus thumbnail can take a while; the URL only has to outlive one attempt.
const SOURCE_URL_TTL_SECONDS = 6 * 3600;

@Processor(VIDEO_QUEUE_NAME, {
  concurrency: parseInt(process.env.VIDEO_WORKER_CONCURRENCY || '1', 10),
})
export class VideoProcessingProcessor extends WorkerHost {
  private readonly logger = new Logger(VideoProcessingProcessor.name);

  constructor(
    @InjectRepository(Video)
    private readonly videoRepository: Repository<Video>,
    private readonly storage: StorageService,
    private readonly media: MediaService,
    @Inject(videoConfig.KEY)
    private readonly config: ConfigType<typeof videoConfig>,
  ) {
    super();
  }

  async process(job: Job<ProcessVideoJobData>): Promise<void> {
    const { videoId, storageKey } = job.data;
    const video = await this.videoRepository.findOneBy({ id: videoId });
    if (!video || video.status !== VideoStatus.PROCESSING) {
      // At-least-once delivery: a redelivered job for a finished video is a no-op.
      this.logger.warn(
        `Skipping job ${job.id}: video ${videoId} is not processing`,
      );
      return;
    }

    const sourceUrl = await this.storage.presignInternalGetObject(
      storageKey,
      SOURCE_URL_TTL_SECONDS,
    );
    const summary = await this.media.probe(sourceUrl);
    const thumbnail = await this.media.extractThumbnail(
      sourceUrl,
      thumbnailTimestamp(summary.durationSeconds),
    );
    const thumbnailKey = thumbnailObjectKey(videoId);
    await this.storage.putObject(thumbnailKey, thumbnail, 'image/jpeg');

    const ready: QueryDeepPartialEntity<Video> = {
      status: VideoStatus.READY,
      duration_seconds: summary.durationSeconds,
      metadata: {
        ...summary,
      } as unknown as QueryDeepPartialEntity<Video>['metadata'],
      thumbnail_key: thumbnailKey,
      error_message: null,
      processed_at: new Date(),
    };
    await this.videoRepository.update(
      { id: videoId, status: VideoStatus.PROCESSING },
      ready,
    );
    this.logger.log(`Video ${videoId} is ready`);
  }

  /**
   * BullMQ emits `failed` for every failed attempt, including the ones it will
   * retry. Only when the job is really in the `failed` state (attempts
   * exhausted or UnrecoverableError) does the video become `error` (TD-07).
   */
  @OnWorkerEvent('failed')
  async onFailed(job: Job<ProcessVideoJobData> | undefined, err: Error) {
    if (!job || !(await job.isFailed())) return;
    await this.videoRepository.update(
      { id: job.data.videoId, status: VideoStatus.PROCESSING },
      {
        status: VideoStatus.ERROR,
        error_message: redactUrls(err.message).slice(
          0,
          MAX_ERROR_MESSAGE_LENGTH,
        ),
        processed_at: new Date(),
      },
    );
    this.logger.error(
      `Video ${job.data.videoId} failed: ${redactUrls(err.message)}`,
    );
  }
}
