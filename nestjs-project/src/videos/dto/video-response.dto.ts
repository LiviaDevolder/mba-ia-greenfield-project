import { VideoStatus } from '../video-status.enum';

export class VideoResponseDto {
  id: string;
  publicId: string;
  title: string;
  status: VideoStatus;
  sizeBytes: number;
  partSizeBytes: number;
  partCount: number;
  durationSeconds: number | null;
  metadata: Record<string, unknown> | null;
  errorMessage: string | null;
  /** Relative URLs; `null` until the video is `ready`. */
  thumbnailUrl: string | null;
  streamUrl: string | null;
  downloadUrl: string | null;
  createdAt: Date;
  processedAt: Date | null;
}
