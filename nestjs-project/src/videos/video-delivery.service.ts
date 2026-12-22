import { Injectable } from '@nestjs/common';
import {
  RangeNotSatisfiableException,
  VideoNotFoundException,
  VideoNotReadyException,
} from '../common/exceptions/domain.exception';
import { StorageService, StoredObject } from '../storage/storage.service';
import { StorageInvalidRangeError } from '../storage/storage.errors';
import { Video } from './entities/video.entity';
import { VideosService } from './videos.service';
import { VideoStatus } from './video-status.enum';

export type DeliveryKind = 'stream' | 'download' | 'thumbnail';

export interface Delivery {
  object: StoredObject;
  video: Video;
}

/** Resolves what to serve for the public delivery endpoints (TD-06). */
@Injectable()
export class VideoDeliveryService {
  constructor(
    private readonly videosService: VideosService,
    private readonly storage: StorageService,
  ) {}

  async open(
    publicId: string,
    kind: DeliveryKind,
    range?: string,
  ): Promise<Delivery> {
    const video = await this.videosService.findByPublicId(publicId);
    if (!video) throw new VideoNotFoundException();
    if (video.status !== VideoStatus.READY) throw new VideoNotReadyException();

    const key = kind === 'thumbnail' ? video.thumbnail_key : video.storage_key;
    if (!key) throw new VideoNotReadyException();

    try {
      const object = await this.storage.getObject(
        key,
        kind === 'thumbnail' ? undefined : range,
      );
      return { object, video };
    } catch (err) {
      if (err instanceof StorageInvalidRangeError) {
        const head = await this.storage.headObject(key);
        throw new RangeNotSatisfiableException(head?.contentLength);
      }
      throw err;
    }
  }
}
