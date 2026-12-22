---
scope_type: phase
related_phases: [3]
status: decided
date: 2026-12-22
scope_description: "Backend foundation for video upload and processing: queue technology, large-file upload strategy, object-storage usage, worker/FFmpeg topology, unique public video URL, streaming/download delivery, status lifecycle with failure handling, and test strategy for infra-dependent code."
---

# Technical Decisions — Phase 03: Upload e Processamento de Vídeos

_Subprojects in scope:_

- `nestjs-project/` — backend that owns the videos module, the storage/queue integration, the migration, and the video worker (a second entrypoint of the same codebase).
- `next-frontend/` — no open decision: the phase brief states the video UI is out of scope for Phase 03 (backend-only phase). TD-02 records the browser-side handshake that a later frontend phase will implement.

> **Provenance note.** This document was produced by following the `research` skill procedure manually (the skill is `disable-model-invocation`, so it was not run as a slash command). Library research used the installed package manifests/typings and the libraries' official documentation; the `context7` MCP server named in `CLAUDE.md` was **not available** in the session that produced this document. The `**Decision:**` lines record that the recommendation was adopted during the AI-assisted execution; they are open to the author's review.

---

## TD-01: Message Queue Technology

**Scope:** Backend

**Capability:** Serviço de processamento em segundo plano (filas)

**Context:** `docs/project-plan.md` and `docs/diagrams/software-arch.mermaid` leave the queue as "TBD". The queue decouples the API from the FFmpeg worker (the API must never process video) and must support retries, backoff and a dead/failed state, because processing a multi-GB file fails in ways that are often transient. It must run as a real service in Docker Compose.

**Options:**

### Option A: BullMQ + Redis (`@nestjs/bullmq`)
- Redis-backed job queue with first-class NestJS integration (`@Processor`, `WorkerHost`, `BullModule.registerQueue`). Per-job attempts, exponential backoff, stable `jobId` for idempotent enqueue, events for failed jobs.
- **Pros:** Documented NestJS path; retry/backoff/`jobId` dedup built in; Redis image is tiny (~40 MB); the API and the worker only share a connection string.
- **Cons:** Adds Redis as a new stateful dependency; durability depends on Redis persistence (AOF) configuration.

### Option B: pg-boss (queue on the existing PostgreSQL)
- Job queue implemented with `SKIP LOCKED` on tables in the existing database.
- **Pros:** No new infrastructure; jobs are transactional with the video row (outbox-like).
- **Cons:** No official NestJS integration (manual provider/wiring); competes for the same Postgres connections/IO as the API; the project plan lists "Message Queue" as its own container in the architecture diagram, so reviewers may not consider it a distinct queue service.

### Option C: RabbitMQ (`@nestjs/microservices` RMQ transport)
- AMQP broker with durable queues, acks, dead-letter exchanges.
- **Pros:** Strongest delivery semantics and routing.
- **Cons:** Heaviest image/RAM (Erlang) for a single-queue use case; retry-with-backoff must be hand-built with DLX/TTL queues; more concepts than the phase needs.

**Recommendation:** Option A — BullMQ gives retry, exponential backoff and idempotent `jobId` out of the box with the officially documented NestJS integration, at the cost of one small Redis container; pg-boss would save a container but forgoes the NestJS integration and shares load with the API's database.

**Decision:** A (BullMQ + Redis) — recommendation adopted.

**Libraries:** `bullmq@^5.x`, `@nestjs/bullmq@^11.x`, Redis 7 (`redis:7-alpine`)

**Revisions:**
- 2026-12-22 — Libraries pinned to `@nestjs/bullmq@^11` (CommonJS) and `bullmq@^5`. Rationale: `@nestjs/bullmq@12` is published as `"type": "module"` (ESM-only) while `nestjs-project/` compiles to CommonJS and runs under Jest's CJS runtime; v11 declares the same peer range for Nest 11 and keeps the API used here (`@Processor`, `WorkerHost`, `@OnWorkerEvent`).

---

## TD-02: Large-File Upload Strategy (10 GB) and Upload Limits

**Scope:** Cross-layer

**Capability:** Upload de vídeos com suporte a arquivos de até 10GB sem impacto na performance; Pré-cadastro automático do vídeo como rascunho ao iniciar o upload

**Context:** The API must not carry the 10 GB body: a proxied upload ties up a request/socket for the whole transfer and puts the bytes through Node. The handshake spans backend (initiate, presign, complete) and frontend/any client (PUT parts), so it is a cross-layer contract. The draft row must exist as soon as the upload starts.

**Options:**

### Option A: Presigned S3 multipart upload (client → storage directly)
- `POST /videos` creates the draft and calls `CreateMultipartUpload`; the client requests presigned `UploadPart` URLs, PUTs parts straight to storage (parallel, resumable per part), then calls `complete` with the part ETags and the API calls `CompleteMultipartUpload`.
- **Pros:** The API only exchanges small JSON bodies; resumable and parallel by construction; native to S3/MinIO; no extra server component.
- **Cons:** Client must implement part slicing and ETag collection; presigned URL host must be reachable by the client (see TD-03); abandoned multipart uploads need lifecycle cleanup.

### Option B: tus resumable-upload server (`@tus/server` with S3 store)
- A tus endpoint receives chunked requests and forwards them to S3.
- **Pros:** Standard resumable protocol with ready client libraries.
- **Cons:** Bytes still pass through the Node API/process; adds a protocol surface and a store to configure; ties the client to tus.

### Option C: Streamed `multipart/form-data` through the API to storage
- The API pipes the request stream (busboy/multer-S3) to `Upload` in the SDK.
- **Pros:** Simplest client (one request).
- **Cons:** Holds an API connection open for the full transfer, no resumability, API bandwidth/CPU is consumed — this is the "wrong path" the brief warns about.

**Recommendation:** Option A — it is the only option where the API never touches the file bytes, which is the explicit acceptance criterion; part size defaults to 100 MiB (≈103 parts at 10 GiB, far below the S3 limit of 10 000 parts; minimum 5 MiB except the last part) and the maximum declared size is 10 GiB (`10 737 418 240` bytes), both configurable by environment variables validated at boot.

**Decision:** A (presigned multipart) — recommendation adopted. Limits: `VIDEO_MAX_SIZE_BYTES=10737418240`, `VIDEO_UPLOAD_PART_SIZE_BYTES=104857600`, presigned part URL TTL 1 hour.

**Libraries:** `@aws-sdk/client-s3@^3.x`, `@aws-sdk/s3-request-presigner@^3.x`

---

## TD-03: Object Storage Usage — SDK, Key Layout and Internal vs Public Endpoint

**Scope:** Cross-layer

**Capability:** Serviço de armazenamento de arquivos (vídeos e thumbnails)

**Context:** The storage service is fixed (S3-compatible; MinIO locally). The open questions are how to use it: which SDK, how objects are keyed, and — critically — which hostname the presigned URLs carry. `CLAUDE.md` mandates Compose service names (`minio`) between containers, but a presigned URL is signed for a specific host and will be used by a client outside Docker.

**Options:**

### Option A: AWS SDK v3 with two endpoints (internal for server I/O, public for presigning)
- `S3_ENDPOINT=http://minio:9000` for API/worker traffic and `S3_PUBLIC_ENDPOINT` (host-reachable, e.g. `http://localhost:9000`) used only to sign presigned URLs; `forcePathStyle: true`. Keys: `videos/{videoId}/original{ext}` and `thumbnails/{videoId}.jpg`, one bucket (`S3_BUCKET`), created idempotently at startup.
- **Pros:** Works for in-container traffic and for external clients; same code against AWS S3 in production (set both endpoints equal/omit); SDK is the canonical S3 client.
- **Cons:** Two settings that must be kept consistent; presigning is local (no network) so a wrong public host fails only on the client.

### Option B: MinIO JS client (`minio`)
- Vendor SDK with `presignedPutObject`/multipart helpers.
- **Pros:** Compact API for MinIO.
- **Cons:** Less portable to AWS S3 in production, which the project plan names as the target; weaker multipart-presign support.

### Option C: Single endpoint behind a hostname alias
- Make the browser and containers use the same name (e.g. `minio` added to the host's `/etc/hosts`).
- **Pros:** One setting.
- **Cons:** Requires host machine configuration outside the repo; not reproducible in a clean clone.

**Recommendation:** Option A — it keeps the "service name, never localhost" rule for container traffic while giving external clients URLs they can reach, and it is the same code path that runs against real S3.

**Decision:** A (AWS SDK v3, dual endpoint) — recommendation adopted.

**Libraries:** `@aws-sdk/client-s3@^3.x`, `@aws-sdk/s3-request-presigner@^3.x`, MinIO server image `pgsty/minio:RELEASE.2026-08-04T00-00-00Z`

**Revisions:**
- 2026-12-22 — Local S3-compatible server image set to `pgsty/minio`. Rationale: the upstream `minio/minio` and `quay.io/minio/minio` images could not be resolved from the registries when checked (`docker manifest inspect` failed), so the community fork of MinIO (same S3 API, same binary name/flags) is used; production would use AWS S3 and no code change is needed.

---

## TD-04: Worker Topology and Media Processing (metadata + thumbnail)

**Scope:** Backend

**Capability:** Serviço de processamento em segundo plano (filas); Processamento automático do vídeo após upload (extração de duração e metadados); Geração automática de thumbnail a partir de um frame do vídeo

**Context:** The architecture diagram has a separate "Video Worker (FFmpeg)" container. The worker must read multi-GB objects without first copying them to local disk, and must produce duration/metadata and a thumbnail.

**Options:**

### Option A: Separate container from the same codebase; `ffprobe`/`ffmpeg` CLIs spawned directly, reading the source through an internal presigned HTTP URL
- A second entrypoint (`src/worker/main.ts`) boots a Nest standalone application context that registers the BullMQ processor. `ffprobe -show_format -show_streams -of json <url>` and `ffmpeg -ss <t> -i <url> -frames:v 1` use HTTP range requests, so only the bytes needed are fetched. The thumbnail is written to a temp file, uploaded to storage, then deleted.
- **Pros:** Process isolation (API stays responsive); no 10 GB local copy; shares entities/config/storage code; no wrapper dependency.
- **Cons:** The image needs FFmpeg installed; behaviour depends on the container's FFmpeg build (HTTP input).

### Option B: Same as A, but download the object to a temp file first
- **Pros:** Works with any FFmpeg build; trivially seekable.
- **Cons:** Needs up to 10 GB of scratch disk per concurrent job and a full-object transfer before the first frame.

### Option C: Process inside the API process (queue consumer in `nestjs-api`)
- **Pros:** One less container.
- **Cons:** CPU-heavy FFmpeg competes with request handling; contradicts the architecture diagram.

**Recommendation:** Option A — range-based reads keep scratch disk and transfer minimal; spawning `ffprobe`/`ffmpeg` directly avoids the unmaintained `fluent-ffmpeg` wrapper. The thumbnail frame is taken at 10 % of the duration (clamped to ≥ 0 s and < duration; 0 s when the duration is unknown) so that it avoids a black first frame. Worker concurrency defaults to 1 because FFmpeg is CPU-bound.

**Decision:** A — recommendation adopted.

**Libraries:** — (FFmpeg/ffprobe are OS packages in the image, not npm libraries)

---

## TD-05: Unique Public Video Identifier (URL)

**Scope:** Backend

**Capability:** URL única por vídeo, sem conflito com outros vídeos

**Context:** Each video needs a URL-safe identifier that cannot collide and, because Phase 05 will serve anonymous viewing, should not be guessable or reveal the row count.

**Options:**

### Option A: Random 11-character base64url id (`public_id`) with a unique index
- 8 random bytes from `crypto.randomBytes` encoded as base64url yield 11 characters (64 bits of entropy). The database UNIQUE constraint is the source of truth; on a unique violation the service regenerates and retries a bounded number of times.
- **Pros:** Short, opaque, YouTube-like; no coordination; collision handled by the constraint, not by hope.
- **Cons:** Requires a retry loop (savepoint-free: a single-row INSERT per attempt).

### Option B: Slug from the title plus a suffix
- **Pros:** Human-readable.
- **Cons:** Title is editable in Phase 04 (links would break or need redirects); title may be empty at draft time; collisions still need a suffix scheme.

### Option C: Expose the UUID primary key
- **Pros:** Zero extra code.
- **Cons:** Long URLs; couples public URLs to the internal key.

**Recommendation:** Option A — stable across edits, short, and collision-safe by the unique constraint.

**Decision:** A — recommendation adopted.

**Libraries:** — (Node `crypto`)

---

## TD-06: Streaming and Download Delivery

**Scope:** Backend

**Capability:** Reprodução via streaming (sem necessidade de download completo); Download do vídeo pelo usuário

**Context:** Playback must not require the whole file, and download must work for multi-GB files. `<video>` elements cannot send an `Authorization` header, and Phase 05 requires anonymous viewing.

**Options:**

### Option A: API endpoints that pipe the object from storage, honouring `Range` (206 Partial Content)
- `GET /videos/:publicId/stream` forwards the `Range` header to `GetObject` and streams the body back with `Content-Range`/`Accept-Ranges`; `GET /videos/:publicId/download` is the same stream with `Content-Disposition: attachment`. Only `ready` videos are served.
- **Pros:** One enforcement point for status/visibility rules (Phase 04 will add visibility there); works regardless of whether storage is reachable by the client; deterministic to test end-to-end.
- **Cons:** Bytes of playback/download traverse the API (streamed with backpressure, constant memory), which costs bandwidth versus handing off to storage.

### Option B: 302 redirect to a presigned `GET` URL
- **Pros:** API carries no bytes; storage handles ranges natively.
- **Cons:** Needs the public storage endpoint reachable by every viewer; URL expiry mid-playback; harder to centralize future access rules.

### Option C: Public bucket with a CDN
- **Pros:** Best at scale.
- **Cons:** Exposes objects without any application-level check; no CDN in the project's stack.

**Recommendation:** Option A — it keeps a single, testable enforcement point and honours `Range` so playback never needs the full file; moving the byte transfer to presigned redirects is a contained later optimization (recorded as a known limitation, not implemented).

**Decision:** A — recommendation adopted. Streaming, download and thumbnail endpoints are `@Public()` and serve only `ready` videos addressed by the unguessable `public_id` (visibility rules are Phase 04's scope).

**Libraries:** —

---

## TD-07: Video Status Lifecycle and Processing-Failure Handling

**Scope:** Backend

**Capability:** Pré-cadastro automático do vídeo como rascunho ao iniciar o upload; Processamento automático do vídeo após upload (extração de duração e metadados)

**Context:** The status is the contract between API, worker and (later) the UI. Failures can occur at completion (storage), at enqueue (Redis down) or during processing (corrupt file).

**Options:**

### Option A: `draft → processing → ready | error`, retries inside the queue
- `draft` from `POST /videos`; `processing` once the API has completed the multipart upload and enqueued the job; the worker sets `ready` (with duration, metadata, thumbnail key) or, after exhausting BullMQ attempts (3, exponential backoff starting at 5 s), `error` with `error_message`. If enqueue fails the API reverts the row to `draft` and answers 503 so `complete` can simply be called again (the S3 completion is idempotent-checked with `HeadObject`; the job id `process-video-{videoId}` prevents duplicates).
- **Pros:** Matches the brief's cycle exactly; failures are visible and recoverable without manual DB edits; idempotent retries.
- **Cons:** A crash between "mark processing" and "enqueue" before the revert could leave a row in `processing` without a job (documented; a reconciler is out of scope).

### Option B: Add an `uploading` status between `draft` and `processing`
- **Pros:** Distinguishes "never started sending" from "sending".
- **Cons:** The API cannot observe bytes going to storage, so the state would be set by a client call and add no reliable information.

### Option C: Transactional outbox in PostgreSQL
- **Pros:** Removes the crash window.
- **Cons:** Needs a relay process and table — disproportionate for this phase.

**Recommendation:** Option A — it matches the required cycle, keeps the retry logic inside the queue, and contains the crash window with a compensating revert.

**Decision:** A — recommendation adopted.

**Libraries:** —

---

## TD-08: Test Strategy for Infrastructure-Dependent Code

**Scope:** Repo-wide

**Capability:** Transversal — covers: Serviço de armazenamento de arquivos (vídeos e thumbnails); Serviço de processamento em segundo plano (filas); Processamento automático do vídeo após upload (extração de duração e metadados); Geração automática de thumbnail a partir de um frame do vídeo

**Context:** The brief says not to mock what can be run for real with the Compose infrastructure, and the repo's testing policy maps DB/service-backed tests to `*.integration-spec.ts` and HTTP tests to `*.e2e-spec.ts`.

**Options:**

### Option A: Real MinIO, Redis and FFmpeg from the Compose stack, isolated per run
- Integration/e2e tests use the Compose services with a dedicated test bucket and queue name, generating a tiny real video with `ffmpeg -f lavfi` in test setup. Unit tests (`*.spec.ts`) mock collaborators only.
- **Pros:** Exercises the real S3 multipart/presign/Range behaviour and real FFmpeg output; matches the repo's pyramid.
- **Cons:** Tests need the stack up; slightly slower.

### Option B: Testcontainers
- **Pros:** Self-contained.
- **Cons:** Needs the Docker socket inside the dev container; duplicates services already in Compose.

### Option C: Mock the S3 client and queue
- **Pros:** Fast.
- **Cons:** Cannot catch presign-host, ETag, Range or FFmpeg problems — the exact risks of this phase.

**Recommendation:** Option A — it is what the brief asks for and the only option that validates the risky integrations.

**Decision:** A — recommendation adopted.

**Libraries:** —

---

## Decisions Summary

| ID | Scope | Decision | Recommendation | Choice |
|----|-------|----------|---------------|--------|
| TD-01 | Backend | Message queue technology | A (BullMQ + Redis) | A |
| TD-02 | Cross-layer | Large-file upload strategy and limits | A (presigned multipart) | A |
| TD-03 | Cross-layer | Object storage usage: SDK, keys, endpoints | A (AWS SDK v3, dual endpoint) | A |
| TD-04 | Backend | Worker topology and media processing | A (separate container, ffprobe/ffmpeg over HTTP range) | A |
| TD-05 | Backend | Unique public video identifier | A (random base64url, unique index) | A |
| TD-06 | Backend | Streaming and download delivery | A (API pipe with Range) | A |
| TD-07 | Backend | Status lifecycle and failure handling | A (draft→processing→ready/error + retries) | A |
| TD-08 | Repo-wide | Test strategy for infra-dependent code | A (real Compose services) | A |
