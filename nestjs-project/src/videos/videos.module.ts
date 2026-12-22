import { BullModule } from '@nestjs/bullmq';
import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ChannelsModule } from '../channels/channels.module';
import { StorageModule } from '../storage/storage.module';
import { Video } from './entities/video.entity';
import { VIDEO_QUEUE_NAME } from './video-processing.constants';
import { VideoDeliveryController } from './video-delivery.controller';
import { VideoDeliveryService } from './video-delivery.service';
import { VideosController } from './videos.controller';
import { VideosService } from './videos.service';

@Module({
  imports: [
    TypeOrmModule.forFeature([Video]),
    BullModule.registerQueue({ name: VIDEO_QUEUE_NAME }),
    ChannelsModule,
    StorageModule,
  ],
  controllers: [VideosController, VideoDeliveryController],
  providers: [VideosService, VideoDeliveryService],
  exports: [TypeOrmModule, VideosService],
})
export class VideosModule {}
