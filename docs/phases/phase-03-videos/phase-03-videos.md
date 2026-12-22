---
kind: phase
name: phase-03-videos
sources_mtime:
  docs/project-plan.md: "2026-12-22T06:08:40-0300"
  docs/decisions/technical-decisions-phase-03-videos.md: "2026-12-22T06:19:26-0300"
  docs/phases/phase-03-videos/context.md: "2026-12-22T06:44:23-0300"
  docs/phases/phase-03-videos/library-refs.md: "2026-12-22T06:19:26-0300"
---

# Phase 03 — Upload e Processamento de Vídeos

## Objective

Deliver the video pipeline: a draft video is pre-registered when an upload starts, the file (up to 10 GiB) goes straight from the client to S3-compatible storage through presigned multipart URLs, a BullMQ job triggers a separate FFmpeg worker that extracts duration/metadata and a thumbnail, each video gets a unique public URL, and ready videos can be streamed (HTTP Range) and downloaded. Storage (MinIO), queue (Redis) and worker run as Docker Compose services.

> Produced by following the `plan-build` procedure manually (not via slash command).

---

## Step Implementations

### SI-03.1 — Dependencies, Configuration Namespaces and Environment Contract

**Description:** Add the Phase 03 configuration namespaces and validated environment variables (storage, queue, video limits), plus the test-only environment overrides.

**Technical actions:**

- Dependencies already installed: `bullmq@^5.x`, `@nestjs/bullmq@^11.x`, `@aws-sdk/client-s3@^3.x`, `@aws-sdk/s3-request-presigner@^3.x` (see `library-refs.md`).
- Create `src/config/storage.config.ts` — `registerAs('storage', ...)`: `endpoint` (`S3_ENDPOINT`), `publicEndpoint` (`S3_PUBLIC_ENDPOINT`), `region` (`S3_REGION`, default `us-east-1`), `accessKey`, `secretKey`, `bucket`.
- Create `src/config/queue.config.ts` — `registerAs('queue', ...)`: `redisHost` (`REDIS_HOST`, default `redis`), `redisPort` (`REDIS_PORT`, default `6379`), `videoQueueName` (`VIDEO_QUEUE_NAME`, default `video-processing`).
- Create `src/config/video.config.ts` — `registerAs('video', ...)`: `maxSizeBytes`, `uploadPartSizeBytes`, `presignTtlSeconds`, `processAttempts`, `processBackoffMs`, `workerConcurrency`.
- Extend `src/config/env.validation.ts` with Joi rules for every new variable (`S3_ENDPOINT`, `S3_PUBLIC_ENDPOINT`, `S3_ACCESS_KEY`, `S3_SECRET_KEY`, `S3_BUCKET` required; the rest with defaults; `VIDEO_UPLOAD_PART_SIZE_BYTES` ≥ 5 242 880; `VIDEO_MAX_SIZE_BYTES` ≤ 5 497 558 138 880). Register the three namespaces in `AppModule`'s `ConfigModule.forRoot({ load })`.
- Update `.env.example` (quote-safe; also fixes the pre-existing unquoted `MAIL_FROM` that breaks `docker compose`) with all variables and Compose-compatible defaults (`S3_ENDPOINT=http://minio:9000`, `S3_PUBLIC_ENDPOINT=http://localhost:9000`, `REDIS_HOST=redis`, MinIO root credentials).
- Create `test/setup-test-env.ts` and add it to `setupFiles` of the unit/integration Jest config (`package.json`) and `test/jest-e2e.json`: when `NODE_ENV=test`, force `S3_BUCKET` to `<bucket>-test`, `VIDEO_QUEUE_NAME` to `video-processing-test` and `VIDEO_UPLOAD_PART_SIZE_BYTES` to 5 242 880, so tests never touch the dev bucket/queue consumed by the worker container.

**Dependencies:** None

**Acceptance criteria:**

- `envValidationSchema` rejects a config missing `S3_BUCKET` and accepts a complete one; defaults apply to optional variables (unit/integration test on the schema).
- `VIDEO_UPLOAD_PART_SIZE_BYTES` below 5 MiB is rejected.
- `docker compose config` succeeds with the committed `.env.example` copied to `.env`.

---

### SI-03.2 — Compose Infrastructure: MinIO, Redis and FFmpeg-Capable Image

**Description:** Add the object storage and queue services to `compose.yaml` and install FFmpeg in the dev image so the same image can run API and worker.

**Technical actions:**

- `Dockerfile.dev`: install `ffmpeg` (provides `ffmpeg` and `ffprobe`) alongside `procps curl`.
- `compose.yaml`: add `minio` (image `pgsty/minio:RELEASE.2026-08-04T00-00-00Z`, `server /data --console-address ":9001"`, ports `9000` and `9001`, root credentials from env, named volume, healthcheck) and `redis` (`redis:7-alpine` with `--appendonly yes`, healthcheck `redis-cli ping`, named volume). `nestjs-api` gets `depends_on` for both (`service_healthy`).
- The worker service is added in SI-03.10.

**Dependencies:** SI-03.1

**Acceptance criteria:**

- `docker compose up -d` brings `db`, `mailpit`, `minio`, `redis`, `nestjs-api` to running/healthy; `ffmpeg -version` and `ffprobe -version` succeed inside `nestjs-api`.
- MinIO answers `GET /minio/health/live` and Redis answers `PING` from inside the Compose network (using service names).

---

### SI-03.3 — Storage Module (S3 Client, Multipart, Presign, Range Read)

**Description:** A `StorageModule` with a single `StorageService` encapsulating all S3 operations, using the dual-endpoint clients from TD-03.

**Technical actions:**

- Create `src/storage/storage.module.ts` (exports `StorageService`) and `src/storage/storage.service.ts` with: `onModuleInit` → ensure bucket (HeadBucket, then CreateBucket) with bounded retry; `createMultipartUpload(key, contentType)`; `presignUploadPart(key, uploadId, partNumber, ttl)` (public-endpoint client); `listParts(key, uploadId)` (paginated); `completeMultipartUpload(key, uploadId, parts)`; `abortMultipartUpload(key, uploadId)`; `headObject(key)` (returns `null` when missing); `getObject(key, range?)` returning `{ body, contentLength, contentRange, contentType, etag, statusCode }`; `putObject(key, body, contentType)`; `presignGetObject(key, ttl)` (internal-endpoint client, used only by the worker for FFmpeg); `deleteObject(key)`.
- Key helpers in `src/storage/storage-keys.ts`: `videoObjectKey(videoId, ext)`, `thumbnailObjectKey(videoId)`.

**Dependencies:** SI-03.1, SI-03.2

**Acceptance criteria:**

- Integration test against real MinIO: multipart round trip (create, presign two parts, PUT them through the presigned URL, complete, head, ranged `getObject` returns the exact requested bytes with a 206 status); abort removes the upload; `headObject` of a missing key returns `null`.
- The presigned part URL contains the public endpoint host, while `presignGetObject` uses the internal host.

---

### SI-03.4 — Video Entity, Migration and Unique Public Id

**Description:** The `videos` table linked to `channels`, the status enum and the unique public-id generator.

**Technical actions:**

- Create `src/videos/entities/video.entity.ts` (`@Entity('videos')`, see Data Model), `src/videos/video-status.enum.ts` (`draft | processing | ready | error`), and add the inverse `@OneToMany(() => Video, ...) videos` to `Channel`.
- Create `src/videos/public-id.util.ts` — `generatePublicId()` returning 11 base64url characters from 8 random bytes.
- Generate the migration with the TypeORM CLI (`migration:generate`) → `src/database/migrations/<timestamp>-CreateVideos.ts`; run it.
- Register the entity in `VideosModule` (`TypeOrmModule.forFeature([Video])`) and add `DELETE FROM "videos"` first in `cleanAllTables`.

**Dependencies:** SI-03.1

**Acceptance criteria:**

- Unit test: `generatePublicId()` returns 11 URL-safe characters and 10 000 generated ids contain no duplicates.
- Integration test: a video persists with a channel; the unique constraint on `public_id` rejects a duplicate; `size_bytes` round-trips as a JS number; deleting through the migration `down` and `up` again works (extends the migration runner test).

---

### SI-03.5 — Videos Module: Draft Pre-Registration, Listing and Detail

**Description:** `POST /videos` creates the draft and starts the multipart upload; owner-only `GET /videos` and `GET /videos/:publicId`.

**Technical actions:**

- Create `VideosModule`, `VideosController`, `VideosService`, DTOs (`CreateVideoDto`), `VideoResponseDto`; add `ChannelsService.findByUserId`.
- Domain exceptions in `domain.exception.ts`: `VideoNotFoundException`, `VideoTooLargeException`, `VideoInvalidStateException` (see Error Catalog).
- `VideosService.createDraft(user, dto)`: resolve the user's channel; reject `sizeBytes > maxSizeBytes`; compute `partCount = ceil(size / partSize)`; insert the draft with a freshly generated `public_id` (bounded retry on unique violation), then call `createMultipartUpload` and store `upload_id` (if storage fails the draft row is deleted). Title defaults to the filename without extension.
- Register `VideosModule` in `AppModule`; apply `@SkipThrottle()` where noted in the API Contracts.

**Dependencies:** SI-03.3, SI-03.4

**Acceptance criteria:**

- E2E: authenticated `POST /videos` → 201 with `status: "draft"`, `publicId`, `partSizeBytes`, `partCount`; a size of 10 GiB is accepted (103 parts) and 10 GiB + 1 byte returns 413 `VIDEO_TOO_LARGE`; non-video content type returns 400; unauthenticated returns 401.
- E2E: another user's `GET /videos/:publicId` returns 404; the owner's returns the video; `GET /videos` lists only the caller's channel videos.
- Unit tests for `createDraft` (unique-violation retry, storage failure cleanup).

---

### SI-03.6 — Upload Handshake: Presigned Parts, Resume, Complete and Abort

**Description:** The remaining multipart endpoints and the transition `draft → processing` with queue enqueue.

**Technical actions:**

- Register the BullMQ root connection (`BullModule.forRootAsync`) and the video queue in `VideosModule`; create `src/videos/video-processing.constants.ts` (job name, payload type, job-id helper `process-video-{videoId}`).
- `POST /videos/:publicId/upload/parts` (presigned URLs for requested part numbers, 1..partCount, max 100 per call), `GET /videos/:publicId/upload/parts` (parts already uploaded, for resume), `POST /videos/:publicId/upload/complete`, `DELETE /videos/:publicId/upload`.
- `complete`: requires status `draft`; requires part numbers and ETags in the body (S3 validates ordering/ETags and rejects an invalid part list); calls `completeMultipartUpload` (if S3 reports the upload no longer exists but `headObject` finds the object with the declared size, continue — idempotent retry); sets `processing` and `upload_completed_at`, enqueues the job with the retry options from config; if enqueue throws it reverts the row to `draft` and raises `VideoQueueUnavailableException` (503). If the final object size differs from the declared `size_bytes`, return 409 `VIDEO_UPLOAD_INCOMPLETE` and keep the video in `draft`.
- `abort`: draft only; aborts the multipart upload and deletes the row.

**Dependencies:** SI-03.5

**Acceptance criteria:**

- E2E with real MinIO and Redis: create → presign 3 parts (5 MiB parts) → PUT each part with `fetch` to the presigned URL → list parts → complete → 202 `processing`; a `video-processing-test` job exists with job id `process-video-{id}`; completing twice does not create a second job.
- E2E: `complete` with a wrong ETag returns 409/400 per the Error Catalog and leaves the video in `draft`.
- Unit: enqueue failure reverts to `draft` and returns 503 (queue mocked to throw — the only mocked collaborator in this SI).
- E2E: `DELETE` on a draft removes the row and the multipart upload; on a non-draft returns 409.

---

### SI-03.7 — Media Service: ffprobe Metadata and Thumbnail Extraction

**Description:** A worker-side service that wraps the `ffprobe`/`ffmpeg` CLIs.

**Technical actions:**

- Create `src/worker/media.service.ts` with `probe(url)` (spawns `ffprobe -v error -print_format json -show_format -show_streams <url>`, enforces a timeout, parses via a pure `parseProbeOutput`) and `extractThumbnail(url, atSeconds)` (spawns `ffmpeg -ss <t> -i <url> -frames:v 1 -vf scale=640:-2 -f image2 -c:v mjpeg pipe:1`-style output to a temp file, reads it, deletes the temp file, returns a `Buffer`).
- `src/worker/probe-parser.ts`: pure function returning `{ durationSeconds, formatName, bitRate, sizeBytes, video: {...} | null, audio: {...} | null }`; throws `NoVideoStreamError` if there is no video stream.
- Thumbnail timestamp rule: `min(duration * 0.1, max(duration - 0.1, 0))`, `0` if the duration is unknown.

**Dependencies:** SI-03.1, SI-03.2

**Acceptance criteria:**

- Unit tests for `parseProbeOutput` (typical output, audio-only → `NoVideoStreamError`, missing duration) and the timestamp rule.
- Integration test with real FFmpeg: generate a 3 s MP4 with `ffmpeg -f lavfi -i testsrc`, probe a `file://`/HTTP source (via MinIO presigned URL), assert duration ≈ 3 s, 1 video stream with the expected width/height; the extracted thumbnail is a valid JPEG (magic bytes `FF D8`) of non-zero size; non-media input rejects.

---

### SI-03.8 — Video Processing Processor and Worker Entrypoint

**Description:** The BullMQ consumer that performs the processing, plus a standalone Nest entrypoint for the worker container.

**Technical actions:**

- Create `src/worker/video-processing.processor.ts` (`@Processor(queue name, { concurrency })`, extends `WorkerHost`): load the video; skip if the status is not `processing` (idempotent redelivery); presign an internal GET URL; `probe`; compute thumbnail timestamp; `extractThumbnail`; `putObject` the thumbnail (`image/jpeg`); update the video to `ready` with `duration_seconds`, `metadata`, `thumbnail_key`, `processed_at`, `error_message = null`. A missing/invalid video stream throws `UnrecoverableError` (no retries).
- `@OnWorkerEvent('failed')`: when the failure is final (`UnrecoverableError` or `attemptsMade >= attempts`) set the video to `error` with a truncated `error_message`.
- Create `src/worker/video-processing.module.ts` (processor, `MediaService`, Video entity, queue registration, `StorageModule`) and `src/worker/worker.module.ts` (ConfigModule, TypeOrm, Bull root + `VideoProcessingModule`) and `src/worker/main.ts` (`NestFactory.createApplicationContext`, `enableShutdownHooks`). Add npm scripts `start:worker` (ts-node, CommonJS override like `seed`) and `start:worker:prod`.
- The queue name is read at module load (`process.env.VIDEO_QUEUE_NAME ?? 'video-processing'`) because `@Processor` needs a static name.

**Dependencies:** SI-03.6, SI-03.7

**Acceptance criteria:**

- Integration test (real Postgres, MinIO, Redis, FFmpeg): put a real generated MP4 in storage, insert a `processing` video, add the job, wait for `ready`; assert duration, metadata, thumbnail object exists and is a JPEG.
- Integration test: a non-video file ends in `error` immediately (no retry) with a message; a transient failure (storage object temporarily missing, then present) succeeds on a retry (small backoff configured for the test).
- Unit test for the final-failure decision function.

---

### SI-03.9 — Delivery Endpoints: Stream, Download and Thumbnail (HTTP Range)

**Description:** Public endpoints that pipe objects from storage honouring `Range`.

**Technical actions:**

- `GET /videos/:publicId/stream`, `GET /videos/:publicId/download`, `GET /videos/:publicId/thumbnail` (`@Public()`, `@SkipThrottle()`), only for `ready` videos (`VideoNotReadyException` 409 otherwise; unknown id 404).
- Forward the `Range` header to `storage.getObject`; respond `206` with `Content-Range`/`Content-Length`/`Accept-Ranges: bytes`/`Content-Type`/`ETag`, or `200` without a range; map S3 `InvalidRange` to 416 `RANGE_NOT_SATISFIABLE`; `download` adds `Content-Disposition: attachment; filename*=UTF-8''<encoded original filename>`; destroy the storage stream when the client disconnects.
- The controller uses `@Res()` only for these three handlers, delegating stream setup to a small `VideoDeliveryService`.

**Dependencies:** SI-03.3, SI-03.4

**Acceptance criteria:**

- E2E (video made `ready` by the real processor): `Range: bytes=0-99` returns 206 with exactly 100 bytes and the matching `Content-Range`; no range returns 200 with the full length equal to the uploaded file; an open-ended range works; an out-of-bounds range returns 416; download returns `Content-Disposition: attachment`; thumbnail returns `image/jpeg`.
- E2E: a `draft`/`processing`/`error` video returns 409 `VIDEO_NOT_READY` on all three; unknown id returns 404.

---

### SI-03.10 — Worker Container in Compose and Full-System Smoke Script

**Description:** Run the worker as its own Compose service and provide a repeatable end-to-end smoke script against the real stack.

**Technical actions:**

- `compose.yaml`: add `video-worker` (same build/image context as `nestjs-api`, bind mount, `depends_on` db/redis/minio healthy, command that waits until `node_modules` is installed — closes DG-1 — then runs `npm run start:worker`, `restart: unless-stopped`).
- Create `nestjs-project/scripts/smoke-video-flow.sh`: registers/confirms a user (via Mailpit API), logs in, generates a small MP4 with ffmpeg, runs the multipart flow with `curl`, polls until `ready`, then checks 206 streaming, download and thumbnail. It exits non-zero on any failure.

**Dependencies:** SI-03.8, SI-03.9

**Acceptance criteria:**

- `docker compose ps` shows `video-worker` running next to `minio`, `redis`, `db`, `mailpit`, `nestjs-api`.
- The smoke script passes against the running stack (worker container processes the job).

---

### SI-03.11 — End-to-End Flows and Failure Paths

**Description:** Consolidated e2e coverage of the full pipeline and its failure/authorization behaviour.

**Technical actions:**

- `test/videos.e2e-spec.ts` (Nest app with the real `VideosModule` plus the processor provider so the job is consumed in-process on the test queue): happy path create → upload → complete → processing → ready → stream/download/thumbnail; failure path (non-video bytes → `error` + `error_message`); authorization (401 without token, 404 for other users); throttling does not affect delivery endpoints.

**Dependencies:** SI-03.9

**Acceptance criteria:**

- `npm run test:e2e` passes in full (Phase 02 e2e suites unchanged and green).

---

### SI-03.12 — Documentation, API Docs and Definition of Done

**Description:** Update the AI documentation and API documentation to match the code and run the full Definition of Done.

**Technical actions:**

- Update root `CLAUDE.md` (queue decided: BullMQ/Redis; compose services) and `nestjs-project/CLAUDE.md` (new "Videos" section: modules, endpoints, queue/worker, storage, env vars, how to run the worker, test isolation) — only files, endpoints and behaviours that exist.
- Regenerate `openapi.json` (`npm run openapi:export`); update `api.http` with the video flow.
- Update `progress.md`; run the full DoD (`npm test -- --runInBand`, `npm run test:e2e`, `npx tsc --noEmit`, `npm run lint`).

**Dependencies:** SI-03.11

**Acceptance criteria:**

- Every file path, endpoint and env var named in the CLAUDE.md files exists in the repository.
- Full suite green, `tsc` exit 0, lint passes.

---

## Technical Specifications

### Data Model

#### Video

| Column | Type | Constraints | Notes |
|--------|------|-------------|-------|
| id | uuid | PK, generated | |
| public_id | varchar(11) | unique, not null | URL identifier (TD-05) |
| channel_id | uuid | FK → channels.id, not null, indexed | Owner channel |
| title | varchar(100) | not null | Defaults to filename without extension |
| original_filename | varchar(255) | not null | |
| content_type | varchar(100) | not null | Declared at creation, `video/*` |
| size_bytes | bigint | not null | Declared size; transformer to JS number (≤ 10 GiB) |
| part_size_bytes | bigint | not null | Part size fixed at creation (survives config changes); transformer to JS number |
| status | enum `video_status` | not null, default `draft`, indexed | `draft`, `processing`, `ready`, `error` |
| storage_key | varchar(255) | not null | `videos/{id}/original{ext}` |
| thumbnail_key | varchar(255) | nullable | `thumbnails/{id}.jpg`, set when `ready` |
| upload_id | varchar(255) | nullable | S3 multipart upload id; cleared after completion/abort |
| duration_seconds | numeric(12,3) | nullable | transformer to number |
| metadata | jsonb | nullable | Parsed ffprobe summary |
| error_message | text | nullable | Set when `error` |
| upload_completed_at | timestamp | nullable | |
| processed_at | timestamp | nullable | |
| created_at / updated_at | timestamp | auto | |

**Relations:** Video → Channel (many-to-one, `channel_id`); Channel → Video (one-to-many).
**Indexes:** `(public_id)` unique, `(channel_id)`, `(status)`.

### API Contracts

All `:publicId` paths use the unique `public_id`. Error bodies follow `{ statusCode, error, message }`.

#### POST /videos (SI-03.5)

- Auth: Bearer. Body: `filename` (string, 1–255, required), `contentType` (string, `^video/`, required), `sizeBytes` (integer ≥ 1, required), `title` (string, 1–100, optional).
- **201:** `{ id, publicId, title, status: "draft", sizeBytes, partSizeBytes, partCount, createdAt }`
- Errors: 400 validation, 401, 413 `VIDEO_TOO_LARGE`.

#### GET /videos (SI-03.5)

- Auth: Bearer. **200:** array of the caller's videos (`id, publicId, title, status, durationSeconds, hasThumbnail, createdAt`) newest first.

#### GET /videos/:publicId (SI-03.5)

- Auth: Bearer, owner. **200:** `{ id, publicId, title, status, sizeBytes, durationSeconds, metadata, errorMessage, thumbnailUrl, streamUrl, downloadUrl, partSizeBytes, partCount, createdAt, processedAt }` (`thumbnailUrl/streamUrl/downloadUrl` are paths, `null` until `ready`).
- Errors: 401, 404 `VIDEO_NOT_FOUND` (also for other owners).

#### POST /videos/:publicId/upload/parts (SI-03.6)

- Auth: owner, status `draft`. Body: `partNumbers: number[]` (1..partCount, 1–100 items, unique). **200:** `{ parts: [{ partNumber, url }], expiresInSeconds }`; the client `PUT`s the raw bytes of each part to `url` and keeps the `ETag` response header.
- Errors: 400, 404, 409 `VIDEO_INVALID_STATE`.

#### GET /videos/:publicId/upload/parts (SI-03.6)

- Auth: owner, status `draft`. **200:** `{ parts: [{ partNumber, size, etag }] }`.

#### POST /videos/:publicId/upload/complete (SI-03.6)

- Auth: owner, status `draft`. Body: `parts: [{ partNumber: number, etag: string }]` (1–10 000). **202:** `{ publicId, status: "processing" }`.
- Errors: 400, 404, 409 `VIDEO_INVALID_STATE`, 409 `VIDEO_UPLOAD_INCOMPLETE`, 503 `VIDEO_QUEUE_UNAVAILABLE`.

#### DELETE /videos/:publicId/upload (SI-03.6)

- Auth: owner, status `draft`. **204.** Errors: 404, 409 `VIDEO_INVALID_STATE`.

#### GET /videos/:publicId/stream (SI-03.9)

- Public. Header `Range: bytes=a-b` optional. **200** (full) or **206** with `Content-Range`; headers `Accept-Ranges: bytes`, `Content-Type`, `Content-Length`, `ETag`.
- Errors: 404, 409 `VIDEO_NOT_READY`, 416 `RANGE_NOT_SATISFIABLE`.

#### GET /videos/:publicId/download (SI-03.9)

- Public. Same as stream plus `Content-Disposition: attachment; filename*=UTF-8''…`.

#### GET /videos/:publicId/thumbnail (SI-03.9)

- Public. **200** `image/jpeg`. Errors: 404, 409 `VIDEO_NOT_READY`.

### Authorization Matrix

| Endpoint | Public | Authenticated | Notes |
|----------|--------|---------------|-------|
| POST /videos | | ✓ | Creates under the caller's channel |
| GET /videos | | ✓ | Caller's channel only |
| GET /videos/:publicId | | ✓ (owner) | Non-owners get 404 |
| POST/GET /videos/:publicId/upload/parts | | ✓ (owner) | `@SkipThrottle()` (many calls per upload) |
| POST /videos/:publicId/upload/complete | | ✓ (owner) | Default throttle |
| DELETE /videos/:publicId/upload | | ✓ (owner) | Default throttle |
| GET /videos/:publicId/stream | ✓ | | `ready` only; `@SkipThrottle()` (range requests) |
| GET /videos/:publicId/download | ✓ | | `ready` only; `@SkipThrottle()` |
| GET /videos/:publicId/thumbnail | ✓ | | `ready` only; `@SkipThrottle()` |

### Error Catalog

| Code | HTTP | Message | Trigger |
|------|------|---------|---------|
| VIDEO_NOT_FOUND | 404 | Video not found | Unknown `publicId`, or the video belongs to another channel |
| VIDEO_TOO_LARGE | 413 | Video exceeds the maximum allowed size | `sizeBytes` > `VIDEO_MAX_SIZE_BYTES` |
| VIDEO_INVALID_STATE | 409 | Operation not allowed in the current video status | Upload operations on a non-`draft` video |
| VIDEO_UPLOAD_INCOMPLETE | 409 | Uploaded object does not match the declared upload | S3 rejects the part list (invalid part/ETag) or the final object size differs from `sizeBytes` |
| VIDEO_NOT_READY | 409 | Video is not ready | Stream/download/thumbnail on a non-`ready` video |
| RANGE_NOT_SATISFIABLE | 416 | Requested range not satisfiable | Range outside the object |
| VIDEO_QUEUE_UNAVAILABLE | 503 | Processing queue is unavailable | Enqueue fails on `complete` |
| VALIDATION_ERROR | 400 | (array of messages) | DTO validation (inherited) |

### Events/Messages

**Queue:** `video-processing` (name from `VIDEO_QUEUE_NAME`); Redis host `redis`.

| Job name | Producer | Consumer | Payload | Job options |
|----------|----------|----------|---------|-------------|
| `process-video` | `VideosService.complete` (API) | `VideoProcessingProcessor` (worker) | `{ videoId: string (uuid), storageKey: string }` | `jobId: process-video-{videoId}`, `attempts: 3`, `backoff: { type: exponential, delay: 5000 }`, `removeOnComplete: true`, `removeOnFail: false` |

**Delivery:** at-least-once; the processor is idempotent (ignores videos whose status is not `processing`). **Terminal outcomes:** success → `ready`; permanent failure (no video stream / corrupt) or retries exhausted → `error`.

**Status transitions:**

| From | To | Actor | Trigger |
|------|----|-------|---------|
| — | draft | API | `POST /videos` |
| draft | processing | API | `complete` succeeded and job enqueued |
| processing | draft | API | enqueue failure (compensation) |
| processing | ready | Worker | metadata + thumbnail stored |
| processing | error | Worker | permanent failure or attempts exhausted |
| draft | (deleted) | API | `DELETE /videos/:publicId/upload` |

### Configuration

| Variable | Default | Used by |
|----------|---------|---------|
| S3_ENDPOINT | — (required) | API, worker (server I/O) |
| S3_PUBLIC_ENDPOINT | — (required) | API (presigned part URLs) |
| S3_REGION | us-east-1 | API, worker |
| S3_ACCESS_KEY / S3_SECRET_KEY | — (required) | API, worker, minio (root user/password) |
| S3_BUCKET | — (required) | API, worker |
| REDIS_HOST / REDIS_PORT | redis / 6379 | API, worker |
| VIDEO_QUEUE_NAME | video-processing | API, worker |
| VIDEO_MAX_SIZE_BYTES | 10737418240 | API |
| VIDEO_UPLOAD_PART_SIZE_BYTES | 104857600 | API |
| VIDEO_PRESIGN_TTL_SECONDS | 3600 | API, worker |
| VIDEO_PROCESS_ATTEMPTS / VIDEO_PROCESS_BACKOFF_MS | 3 / 5000 | API (job options) |
| VIDEO_WORKER_CONCURRENCY | 1 | worker |

---

## Dependency Map

```
SI-03.1 (no deps)
├── SI-03.2
│   └── SI-03.3
├── SI-03.4
└── SI-03.7

SI-03.3 + SI-03.4
├── SI-03.5
│   └── SI-03.6
└── SI-03.9

SI-03.6 + SI-03.7
└── SI-03.8

SI-03.8 + SI-03.9
└── SI-03.10

SI-03.9 + SI-03.10
└── SI-03.11
    └── SI-03.12
```

Linearized implementation order: SI-03.1 → SI-03.2 → SI-03.3, SI-03.4, SI-03.7 → SI-03.5 → SI-03.6 → SI-03.8 → SI-03.9 → SI-03.10 → SI-03.11 → SI-03.12

## Deliverables

- [ ] Video upload of up to 10 GiB through presigned S3 multipart URLs (API never carries the file bytes); declared size validated server-side
- [ ] Draft video pre-registered when the upload starts; resume (list parts) and abort supported
- [ ] Unique 11-character public id per video (unique constraint + collision retry)
- [ ] BullMQ queue on Redis and a separate FFmpeg worker container consuming it, with retries/backoff
- [ ] Automatic processing: duration and metadata (ffprobe) and JPEG thumbnail (ffmpeg) stored in object storage
- [ ] Status cycle `draft → processing → ready | error` reflected in PostgreSQL, with failure handling
- [ ] Streaming with HTTP Range (206) and download endpoints; thumbnail endpoint
- [ ] `videos` migration, entity linked to channels
- [ ] MinIO, Redis and the video worker in `compose.yaml` next to the existing stack
- [ ] Unit, integration (real MinIO/Redis/Postgres/FFmpeg) and e2e tests green; `tsc` exit 0; lint passes
- [ ] `CLAUDE.md` files updated to match the code
