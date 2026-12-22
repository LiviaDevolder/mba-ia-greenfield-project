import { Controller, Get, Headers, Param, Res } from '@nestjs/common';
import {
  ApiOperation,
  ApiProduces,
  ApiResponse,
  ApiTags,
  getSchemaPath,
} from '@nestjs/swagger';
import { SkipThrottle } from '@nestjs/throttler';
import type { Response } from 'express';
import { pipeline } from 'stream/promises';
import { Public } from '../auth/decorators/public.decorator';
import { ApiErrorEnvelope } from '../common/openapi/api-error-envelope.dto';
import {
  Delivery,
  DeliveryKind,
  VideoDeliveryService,
} from './video-delivery.service';

const errorSchema = { $ref: getSchemaPath(ApiErrorEnvelope) };

function contentDisposition(filename: string): string {
  const fallback = filename.replace(/[^\x20-\x7e]|["\\]/g, '_');
  return `attachment; filename="${fallback}"; filename*=UTF-8''${encodeURIComponent(filename)}`;
}

@ApiTags('videos')
@Public()
@SkipThrottle()
@Controller('videos')
export class VideoDeliveryController {
  constructor(private readonly delivery: VideoDeliveryService) {}

  @Get(':publicId/stream')
  @ApiOperation({
    summary: 'Stream a video (HTTP Range supported)',
    description:
      'Public. Honours the `Range` header and answers `206 Partial Content`, so players can seek without downloading the whole file. Only `ready` videos are served.',
  })
  @ApiProduces('video/mp4', 'video/webm', 'video/x-matroska')
  @ApiResponse({ status: 200, description: 'Full content' })
  @ApiResponse({ status: 206, description: 'Partial content' })
  @ApiResponse({
    status: 404,
    description: 'Video not found',
    schema: errorSchema,
  })
  @ApiResponse({
    status: 409,
    description: 'Video is not ready',
    schema: errorSchema,
  })
  @ApiResponse({
    status: 416,
    description: 'Range not satisfiable',
    schema: errorSchema,
  })
  async stream(
    @Param('publicId') publicId: string,
    @Headers('range') range: string | undefined,
    @Res() res: Response,
  ): Promise<void> {
    await this.send(
      res,
      await this.delivery.open(publicId, 'stream', range),
      'stream',
    );
  }

  @Get(':publicId/download')
  @ApiOperation({
    summary: 'Download the original video file',
    description:
      'Public. Same payload as `stream` with `Content-Disposition: attachment`.',
  })
  @ApiProduces('video/mp4', 'video/webm', 'video/x-matroska')
  @ApiResponse({ status: 200, description: 'Full content' })
  @ApiResponse({ status: 206, description: 'Partial content' })
  @ApiResponse({
    status: 404,
    description: 'Video not found',
    schema: errorSchema,
  })
  @ApiResponse({
    status: 409,
    description: 'Video is not ready',
    schema: errorSchema,
  })
  @ApiResponse({
    status: 416,
    description: 'Range not satisfiable',
    schema: errorSchema,
  })
  async download(
    @Param('publicId') publicId: string,
    @Headers('range') range: string | undefined,
    @Res() res: Response,
  ): Promise<void> {
    await this.send(
      res,
      await this.delivery.open(publicId, 'download', range),
      'download',
    );
  }

  @Get(':publicId/thumbnail')
  @ApiOperation({ summary: 'Get the generated thumbnail (JPEG)' })
  @ApiProduces('image/jpeg')
  @ApiResponse({ status: 200, description: 'JPEG image' })
  @ApiResponse({
    status: 404,
    description: 'Video not found',
    schema: errorSchema,
  })
  @ApiResponse({
    status: 409,
    description: 'Video is not ready',
    schema: errorSchema,
  })
  async thumbnail(
    @Param('publicId') publicId: string,
    @Res() res: Response,
  ): Promise<void> {
    await this.send(
      res,
      await this.delivery.open(publicId, 'thumbnail'),
      'thumbnail',
    );
  }

  private async send(
    res: Response,
    { object, video }: Delivery,
    kind: DeliveryKind,
  ) {
    res.status(object.statusCode);
    res.setHeader(
      'Content-Type',
      kind === 'thumbnail' ? 'image/jpeg' : video.content_type,
    );
    res.setHeader('Content-Length', object.contentLength);
    if (kind !== 'thumbnail') res.setHeader('Accept-Ranges', 'bytes');
    if (object.contentRange)
      res.setHeader('Content-Range', object.contentRange);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    if (object.etag) res.setHeader('ETag', object.etag);
    if (kind === 'download') {
      res.setHeader(
        'Content-Disposition',
        contentDisposition(video.original_filename),
      );
    }
    if (res.req.method === 'HEAD') {
      // Headers only: do not pull the object through the API.
      object.body.destroy();
      res.end();
      return;
    }
    try {
      // pipeline() destroys the storage stream if the client goes away mid-transfer.
      await pipeline(object.body, res);
    } catch (err) {
      if (
        (err as NodeJS.ErrnoException).code !== 'ERR_STREAM_PREMATURE_CLOSE'
      ) {
        throw err;
      }
    }
  }
}
