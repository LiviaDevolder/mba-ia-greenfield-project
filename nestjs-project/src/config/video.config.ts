import { registerAs } from '@nestjs/config';

const TEN_GIB = 10 * 1024 ** 3;
const HUNDRED_MIB = 100 * 1024 ** 2;

export default registerAs('video', () => ({
  maxSizeBytes: parseInt(process.env.VIDEO_MAX_SIZE_BYTES || `${TEN_GIB}`, 10),
  uploadPartSizeBytes: parseInt(
    process.env.VIDEO_UPLOAD_PART_SIZE_BYTES || `${HUNDRED_MIB}`,
    10,
  ),
  presignTtlSeconds: parseInt(
    process.env.VIDEO_PRESIGN_TTL_SECONDS || '3600',
    10,
  ),
  processAttempts: parseInt(process.env.VIDEO_PROCESS_ATTEMPTS || '3', 10),
  processBackoffMs: parseInt(
    process.env.VIDEO_PROCESS_BACKOFF_MS || '5000',
    10,
  ),
  workerConcurrency: parseInt(process.env.VIDEO_WORKER_CONCURRENCY || '1', 10),
}));
