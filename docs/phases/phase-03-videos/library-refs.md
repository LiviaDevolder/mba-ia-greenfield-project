---
libs:
  bullmq:
    version: "^5.x (installed 5.81.6)"
    source: "installed package typings + official docs (docs.bullmq.io)"
    fetched_at: "2026-12-22T06:40:00-03:00"
  "@nestjs/bullmq":
    version: "^11.x (installed 11.0.5)"
    source: "installed package typings + official NestJS queues docs"
    fetched_at: "2026-12-22T06:40:00-03:00"
  "@aws-sdk/client-s3":
    version: "^3.x (installed 3.1195.0)"
    source: "installed package typings + AWS SDK for JavaScript v3 docs"
    fetched_at: "2026-12-22T06:40:00-03:00"
  "@aws-sdk/s3-request-presigner":
    version: "^3.x (installed 3.1195.0)"
    source: "installed package typings + AWS SDK for JavaScript v3 docs"
    fetched_at: "2026-12-22T06:40:00-03:00"
sources_mtime:
  docs/decisions/technical-decisions-phase-03-videos.md: "2026-12-22T06:18:28-0300"
---

# phase-03-videos — Library References

Distilled API notes for the libraries decided in this phase.

> **Provenance:** the `context7` MCP server required by `CLAUDE.md` was **not available** in the session that wrote this file, so `context7_id` fields are absent. The notes below were checked against the installed packages' type declarations in `nestjs-project/node_modules` and the official documentation. Re-fetch via context7 if it becomes available.

## bullmq + @nestjs/bullmq

- **Version constraint:** `@nestjs/bullmq@^11` (CommonJS). `@nestjs/bullmq@12` is `"type": "module"` and was rejected (see TD-01 Revisions). `bullmq@^5` satisfies the peer range.
- **Root connection:** `BullModule.forRootAsync({ inject: [queueConfig.KEY], useFactory: (cfg) => ({ connection: { host: cfg.redisHost, port: cfg.redisPort } }) })`. Host is the Compose service name `redis`.
- **Queue registration:** `BullModule.registerQueue({ name: VIDEO_PROCESSING_QUEUE })`; inject with `@InjectQueue(name) queue: Queue`.
- **Enqueue (idempotent):** `queue.add(jobName, payload, { jobId, attempts: 3, backoff: { type: 'exponential', delay: 5000 }, removeOnComplete: true, removeOnFail: false })`. BullMQ rejects custom job ids that contain `:`, so the plan uses `process-video-{videoId}`.
- **Processor:** `@Processor(name) class X extends WorkerHost { async process(job: Job<Payload>) {...} }`. Worker concurrency via `@Processor(name, { concurrency: 1 })`.
- **Failure event:** `@OnWorkerEvent('failed') onFailed(job: Job | undefined, err: Error)`; the final failure is when `job.attemptsMade >= (job.opts.attempts ?? 1)`.
- **Standalone worker process:** `NestFactory.createApplicationContext(WorkerModule)` registers the processors without an HTTP server; call `app.enableShutdownHooks()` so BullMQ closes the worker on SIGTERM.

## @aws-sdk/client-s3 + @aws-sdk/s3-request-presigner

- **Client for MinIO:** `new S3Client({ region, endpoint, forcePathStyle: true, credentials: { accessKeyId, secretAccessKey } })`. Two clients: one with the internal endpoint (server I/O) and one with the public endpoint (presigning only).
- **Multipart:** `CreateMultipartUploadCommand({ Bucket, Key, ContentType })` → `UploadId`; presign each part with `getSignedUrl(client, new UploadPartCommand({ Bucket, Key, UploadId, PartNumber }), { expiresIn })`; finish with `CompleteMultipartUploadCommand({ Bucket, Key, UploadId, MultipartUpload: { Parts: [{ PartNumber, ETag }] } })` (parts sorted ascending); resume with `ListPartsCommand`; cancel with `AbortMultipartUploadCommand`.
- **Limits (S3):** 1–10 000 parts, each ≥ 5 MiB except the last, max part 5 GiB, max object 5 TiB.
- **Existence/size:** `HeadObjectCommand` → `ContentLength`, `ContentType`; a missing key throws an error with `name === 'NotFound'` (`$metadata.httpStatusCode === 404`).
- **Range read:** `GetObjectCommand({ Bucket, Key, Range: 'bytes=0-1023' })` → `Body` is a Node `Readable` (`Body as Readable`) plus `ContentRange`, `ContentLength`, `ContentType`.
- **Bucket bootstrap:** `HeadBucketCommand`; on 404 `CreateBucketCommand`.
- **Presigned GET for FFmpeg:** `getSignedUrl(internalClient, new GetObjectCommand({ Bucket, Key }), { expiresIn })`.
