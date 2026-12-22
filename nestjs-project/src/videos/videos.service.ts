import { randomUUID } from 'crypto';
import { InjectQueue } from '@nestjs/bullmq';
import { Inject, Injectable, Logger } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import type { Queue } from 'bullmq';
import { QueryFailedError, Repository } from 'typeorm';
import type { QueryDeepPartialEntity } from 'typeorm/query-builder/QueryPartialEntity';
import {
  VideoInvalidPartNumberException,
  VideoInvalidStateException,
  VideoNotFoundException,
  VideoQueueUnavailableException,
  VideoTooLargeException,
  VideoUploadIncompleteException,
} from '../common/exceptions/domain.exception';
import { ChannelsService } from '../channels/channels.service';
import videoConfig from '../config/video.config';
import { StorageService } from '../storage/storage.service';
import { videoObjectKey } from '../storage/storage-keys';
import {
  StorageInvalidPartsError,
  StorageNoSuchUploadError,
} from '../storage/storage.errors';
import { CompleteUploadDto } from './dto/complete-upload.dto';
import { CreateVideoDto } from './dto/create-video.dto';
import { PresignPartsDto } from './dto/presign-parts.dto';
import { VideoResponseDto } from './dto/video-response.dto';
import { Video } from './entities/video.entity';
import { generatePublicId } from './public-id.util';
import {
  PROCESS_VIDEO_JOB,
  ProcessVideoJobData,
  VIDEO_QUEUE_NAME,
  processVideoJobId,
} from './video-processing.constants';
import { VideoStatus } from './video-status.enum';

const PG_UNIQUE_VIOLATION = '23505';
const PUBLIC_ID_COLUMN = 'public_id';
const MAX_PUBLIC_ID_ATTEMPTS = 5;

function isPublicIdCollision(err: unknown): boolean {
  if (!(err instanceof QueryFailedError)) return false;
  const e = err as QueryFailedError & { code?: string; detail?: string };
  return (
    e.code === PG_UNIQUE_VIOLATION &&
    typeof e.detail === 'string' &&
    e.detail.includes(PUBLIC_ID_COLUMN)
  );
}

function titleFromFilename(filename: string): string {
  const base = filename.replace(/\.[^./\\]+$/, '').trim();
  return (base || filename).slice(0, 100);
}

@Injectable()
export class VideosService {
  private readonly logger = new Logger(VideosService.name);

  constructor(
    @InjectRepository(Video)
    private readonly videoRepository: Repository<Video>,
    private readonly channelsService: ChannelsService,
    private readonly storage: StorageService,
    @InjectQueue(VIDEO_QUEUE_NAME)
    private readonly queue: Queue<ProcessVideoJobData>,
    @Inject(videoConfig.KEY)
    private readonly config: ConfigType<typeof videoConfig>,
  ) {}

  /** Pre-registers the draft and starts the multipart upload (no bytes pass through the API). */
  async createDraft(
    userId: string,
    dto: CreateVideoDto,
  ): Promise<VideoResponseDto> {
    if (dto.sizeBytes > this.config.maxSizeBytes) {
      throw new VideoTooLargeException();
    }
    const channel = await this.channelsService.findByUserId(userId);
    if (!channel) {
      throw new Error(`User ${userId} has no channel (1:1 invariant broken)`);
    }

    const id = randomUUID();
    const storageKey = videoObjectKey(id, dto.filename);
    await this.insertWithUniquePublicId({
      id,
      channel_id: channel.id,
      title: dto.title ?? titleFromFilename(dto.filename),
      original_filename: dto.filename,
      content_type: dto.contentType,
      size_bytes: dto.sizeBytes,
      part_size_bytes: this.config.uploadPartSizeBytes,
      storage_key: storageKey,
    });

    try {
      const uploadId = await this.storage.createMultipartUpload(
        storageKey,
        dto.contentType,
      );
      await this.videoRepository.update(id, { upload_id: uploadId });
    } catch (err) {
      await this.videoRepository.delete(id);
      throw err;
    }

    return this.toResponse(await this.videoRepository.findOneByOrFail({ id }));
  }

  async listForUser(userId: string): Promise<VideoResponseDto[]> {
    const videos = await this.videoRepository.find({
      where: { channel: { user_id: userId } },
      order: { created_at: 'DESC' },
    });
    return videos.map((v) => this.toResponse(v));
  }

  async getForOwner(
    userId: string,
    publicId: string,
  ): Promise<VideoResponseDto> {
    return this.toResponse(await this.findOwned(userId, publicId));
  }

  async presignParts(
    userId: string,
    publicId: string,
    dto: PresignPartsDto,
  ): Promise<{
    parts: { partNumber: number; url: string }[];
    expiresInSeconds: number;
  }> {
    const video = await this.findOwnedDraft(userId, publicId);
    const partCount = this.partCountOf(video);
    if (dto.partNumbers.some((n) => n < 1 || n > partCount)) {
      throw new VideoInvalidPartNumberException();
    }
    const parts = await Promise.all(
      dto.partNumbers.map(async (partNumber) => ({
        partNumber,
        url: await this.storage.presignUploadPart(
          video.storage_key,
          video.upload_id as string,
          partNumber,
          this.config.presignTtlSeconds,
          this.expectedPartSize(video, partNumber, partCount),
        ),
      })),
    );
    return { parts, expiresInSeconds: this.config.presignTtlSeconds };
  }

  /** Exact byte length the client must send for a part (all but the last are part_size_bytes). */
  private expectedPartSize(
    video: Video,
    partNumber: number,
    partCount: number,
  ): number {
    const partSize = Number(video.part_size_bytes);
    if (partNumber < partCount) return partSize;
    return Number(video.size_bytes) - partSize * (partCount - 1);
  }

  async listUploadedParts(
    userId: string,
    publicId: string,
  ): Promise<{ parts: { partNumber: number; size: number; etag: string }[] }> {
    const video = await this.findOwnedDraft(userId, publicId);
    try {
      return {
        parts: await this.storage.listParts(
          video.storage_key,
          video.upload_id as string,
        ),
      };
    } catch (err) {
      if (err instanceof StorageNoSuchUploadError) return { parts: [] };
      throw err;
    }
  }

  /** draft → processing: completes the multipart upload and enqueues the job (TD-07). */
  async completeUpload(
    userId: string,
    publicId: string,
    dto: CompleteUploadDto,
  ): Promise<{ publicId: string; status: VideoStatus }> {
    const video = await this.findOwnedDraft(userId, publicId);

    try {
      await this.storage.completeMultipartUpload(
        video.storage_key,
        video.upload_id as string,
        dto.parts,
      );
    } catch (err) {
      if (err instanceof StorageInvalidPartsError) {
        throw new VideoUploadIncompleteException(err.message);
      }
      // A previous attempt may already have completed the upload (e.g. the
      // enqueue failed afterwards). The object check below decides.
      if (!(err instanceof StorageNoSuchUploadError)) throw err;
    }

    const head = await this.storage.headObject(video.storage_key);
    if (!head) {
      throw new VideoUploadIncompleteException('Uploaded object not found');
    }
    if (head.contentLength !== video.size_bytes) {
      await this.storage.deleteObject(video.storage_key);
      throw new VideoUploadIncompleteException(
        `Uploaded size (${head.contentLength}) differs from the declared size (${video.size_bytes}); discard this draft and start over`,
      );
    }

    const moved = await this.videoRepository.update(
      { id: video.id, status: VideoStatus.DRAFT },
      { status: VideoStatus.PROCESSING, upload_completed_at: new Date() },
    );
    if (!moved.affected) throw new VideoInvalidStateException();

    try {
      await this.queue.add(
        PROCESS_VIDEO_JOB,
        { videoId: video.id, storageKey: video.storage_key },
        {
          jobId: processVideoJobId(video.id),
          attempts: this.config.processAttempts,
          backoff: { type: 'exponential', delay: this.config.processBackoffMs },
          removeOnComplete: true,
          removeOnFail: false,
        },
      );
    } catch (err) {
      this.logger.error(`Failed to enqueue video ${video.id}`, err as Error);
      await this.videoRepository.update(
        { id: video.id },
        { status: VideoStatus.DRAFT, upload_completed_at: null },
      );
      throw new VideoQueueUnavailableException();
    }

    await this.videoRepository.update({ id: video.id }, { upload_id: null });
    return { publicId, status: VideoStatus.PROCESSING };
  }

  async abortUpload(userId: string, publicId: string): Promise<void> {
    const video = await this.findOwnedDraft(userId, publicId);
    await this.storage.abortMultipartUpload(
      video.storage_key,
      video.upload_id as string,
    );
    await this.storage.deleteObject(video.storage_key);
    await this.videoRepository.delete(video.id);
  }

  /** Looks a video up by public id for delivery; used by the delivery service. */
  async findByPublicId(publicId: string): Promise<Video | null> {
    return this.videoRepository.findOne({ where: { public_id: publicId } });
  }

  private async insertWithUniquePublicId(
    values: QueryDeepPartialEntity<Video>,
  ): Promise<void> {
    for (let attempt = 1; ; attempt++) {
      try {
        await this.videoRepository.insert({
          ...values,
          public_id: generatePublicId(),
        });
        return;
      } catch (err) {
        if (!isPublicIdCollision(err) || attempt >= MAX_PUBLIC_ID_ATTEMPTS) {
          throw err;
        }
      }
    }
  }

  private async findOwned(userId: string, publicId: string): Promise<Video> {
    const video = await this.videoRepository.findOne({
      where: { public_id: publicId, channel: { user_id: userId } },
    });
    if (!video) throw new VideoNotFoundException();
    return video;
  }

  private async findOwnedDraft(
    userId: string,
    publicId: string,
  ): Promise<Video> {
    const video = await this.findOwned(userId, publicId);
    if (video.status !== VideoStatus.DRAFT) {
      throw new VideoInvalidStateException();
    }
    return video;
  }

  private partCountOf(video: Video): number {
    return Math.max(1, Math.ceil(video.size_bytes / video.part_size_bytes));
  }

  private toResponse(video: Video): VideoResponseDto {
    const ready = video.status === VideoStatus.READY;
    const base = `/videos/${video.public_id}`;
    return {
      id: video.id,
      publicId: video.public_id,
      title: video.title,
      status: video.status,
      sizeBytes: video.size_bytes,
      partSizeBytes: video.part_size_bytes,
      partCount: this.partCountOf(video),
      durationSeconds: video.duration_seconds,
      metadata: video.metadata,
      errorMessage: video.error_message,
      thumbnailUrl: ready && video.thumbnail_key ? `${base}/thumbnail` : null,
      streamUrl: ready ? `${base}/stream` : null,
      downloadUrl: ready ? `${base}/download` : null,
      createdAt: video.created_at,
      processedAt: video.processed_at,
    };
  }
}
