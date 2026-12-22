import { BullModule } from '@nestjs/bullmq';
import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { StorageModule } from '../storage/storage.module';
import { Video } from '../videos/entities/video.entity';
import { VIDEO_QUEUE_NAME } from '../videos/video-processing.constants';
import { MediaService } from './media.service';
import { VideoProcessingProcessor } from './video-processing.processor';

/**
 * The queue consumer. Needs a root `ConfigModule`, `TypeOrmModule` and
 * `BullModule.forRoot*` from its host: the worker process (`WorkerModule`) or a
 * test that boots the full `AppModule` and wants jobs consumed in-process.
 */
@Module({
  imports: [
    TypeOrmModule.forFeature([Video]),
    BullModule.registerQueue({ name: VIDEO_QUEUE_NAME }),
    StorageModule,
  ],
  providers: [MediaService, VideoProcessingProcessor],
})
export class VideoProcessingModule {}
