// Test isolation for the video pipeline (see docs/decisions TD-08).
// Tests run against the same MinIO/Redis as the dev stack, but must never touch
// the dev bucket or the queue consumed by the `video-worker` container.
// Runs after `dotenv/config`, so it overrides whatever `.env` provides.
if (process.env.NODE_ENV === 'test') {
  const bucket = process.env.S3_BUCKET ?? 'streamtube-videos';
  if (!bucket.endsWith('-test')) {
    process.env.S3_BUCKET = `${bucket}-test`;
  }
  // Tests run inside the container, where `localhost` is not MinIO: use the
  // internal endpoint for presigned URLs too (the dual-endpoint behaviour has its
  // own unit test).
  process.env.S3_PUBLIC_ENDPOINT = process.env.S3_ENDPOINT;
  process.env.VIDEO_QUEUE_NAME = 'video-processing-test';
  process.env.VIDEO_UPLOAD_PART_SIZE_BYTES = '5242880';
  process.env.VIDEO_PROCESS_BACKOFF_MS = '200';
}
