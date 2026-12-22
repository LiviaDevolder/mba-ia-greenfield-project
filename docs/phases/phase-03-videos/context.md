---
kind: phase
name: phase-03-videos
sources_mtime:
  docs/project-plan.md: "2026-12-22T06:08:40-03:00"
  docs/decisions/technical-decisions-phase-03-videos.md: "2026-12-22T06:18:28-03:00"
  docs/decisions/technical-decisions-phase-02-auth.md: "2026-12-22T06:12:31-03:00"
  docs/decisions/technical-decisions-phase-01-configuracao-base.md: "2026-12-22T06:12:31-03:00"
---

# phase-03-videos — Context

> Produced by following the `plan-context` procedure manually (not via slash command). Inherited material was read directly from `docs/decisions/` and the phase 01/02 plan folders instead of through the `*-reader` sub-agents.

## Scope

**Phase name:** Fase 03 — Upload e Processamento de Vídeos

**Capabilities**

- Serviço de armazenamento de arquivos (vídeos e thumbnails)
- Serviço de processamento em segundo plano (filas)
- Upload de vídeos com suporte a arquivos de até 10GB sem impacto na performance
- Pré-cadastro automático do vídeo como rascunho ao iniciar o upload
- Processamento automático do vídeo após upload (extração de duração e metadados)
- Geração automática de thumbnail a partir de um frame do vídeo
- URL única por vídeo, sem conflito com outros vídeos
- Reprodução via streaming (sem necessidade de download completo)
- Download do vídeo pelo usuário

**Out of scope:** video UI (frontend), editing title/description/category/visibility, publish flow, channel dashboard (Phase 04), watch page, view counts (Phase 05), comments/likes/subscriptions (Phase 06+).

**Deliverables:** upload de até 10GB funcional, processamento automático do vídeo, streaming funcionando, URLs únicas geradas.

**Affected subprojects:** `nestjs-project/`

**Deferred subprojects:** `next-frontend/` — the assignment states the video interface is not part of this phase.

**Sequencing notes:** Depends on Fase 01 and Fase 02 (JWT guard, channels, config, migrations).

**Neighbors (for boundary detection only):** Fase 02 (prior), Fase 04 — Gerenciamento de Vídeos e Canal (next; owns edit/publish/visibility).

## Decisions Index

| Ref | Source | Scope | Topic | Status | Decision | Libraries |
|-----|--------|-------|-------|--------|----------|-----------|
| phase-03-videos/TD-01 | technical-decisions-phase-03-videos.md | Backend | Message Queue Technology | decided | A (BullMQ + Redis) | bullmq@^5.x, @nestjs/bullmq@^11.x |
| phase-03-videos/TD-02 | technical-decisions-phase-03-videos.md | Cross-layer | Large-File Upload Strategy and Limits | decided | A (presigned S3 multipart) | @aws-sdk/client-s3@^3.x, @aws-sdk/s3-request-presigner@^3.x |
| phase-03-videos/TD-03 | technical-decisions-phase-03-videos.md | Cross-layer | Object Storage Usage (SDK, keys, endpoints) | decided | A (AWS SDK v3, dual endpoint) | @aws-sdk/client-s3@^3.x, @aws-sdk/s3-request-presigner@^3.x |
| phase-03-videos/TD-04 | technical-decisions-phase-03-videos.md | Backend | Worker Topology and Media Processing | decided | A (separate container, ffprobe/ffmpeg over HTTP range) | — |
| phase-03-videos/TD-05 | technical-decisions-phase-03-videos.md | Backend | Unique Public Video Identifier | decided | A (random base64url, unique index) | — |
| phase-03-videos/TD-06 | technical-decisions-phase-03-videos.md | Backend | Streaming and Download Delivery | decided | A (API pipe with Range) | — |
| phase-03-videos/TD-07 | technical-decisions-phase-03-videos.md | Backend | Status Lifecycle and Failure Handling | decided | A (draft→processing→ready/error + queue retries) | — |
| phase-03-videos/TD-08 | technical-decisions-phase-03-videos.md | Repo-wide | Test Strategy for Infra-Dependent Code | decided | A (real Compose services) | — |

_Source files:_

- `docs/decisions/technical-decisions-phase-03-videos.md`

## Capability Coverage

| Capability | Covered by |
|------------|------------|
| Serviço de armazenamento de arquivos (vídeos e thumbnails) | phase-03-videos/TD-03, phase-03-videos/TD-08 |
| Serviço de processamento em segundo plano (filas) | phase-03-videos/TD-01, phase-03-videos/TD-04, phase-03-videos/TD-08 |
| Upload de vídeos com suporte a arquivos de até 10GB sem impacto na performance | phase-03-videos/TD-02 |
| Pré-cadastro automático do vídeo como rascunho ao iniciar o upload | phase-03-videos/TD-02, phase-03-videos/TD-07 |
| Processamento automático do vídeo após upload (extração de duração e metadados) | phase-03-videos/TD-04, phase-03-videos/TD-07, phase-03-videos/TD-08 |
| Geração automática de thumbnail a partir de um frame do vídeo | phase-03-videos/TD-04, phase-03-videos/TD-08 |
| URL única por vídeo, sem conflito com outros vídeos | phase-03-videos/TD-05 |
| Reprodução via streaming (sem necessidade de download completo) | phase-03-videos/TD-06 |
| Download do vídeo pelo usuário | phase-03-videos/TD-06 |

## Decisions Detail

### phase-03-videos/TD-01

**Recommendation:** Option A (BullMQ + Redis) — BullMQ gives retry, exponential backoff and idempotent `jobId` out of the box with the officially documented NestJS integration, at the cost of one small Redis container; pg-boss would save a container but forgoes the NestJS integration and shares load with the API's database.

**Libraries:** `bullmq@^5.x`, `@nestjs/bullmq@^11.x`, Redis 7

**Revisions:** 2026-12-22 — pinned `@nestjs/bullmq@^11` (v12 is ESM-only; the project is CommonJS).

### phase-03-videos/TD-02

**Recommendation:** Option A (presigned S3 multipart) — the only option where the API never touches the file bytes; part size 100 MiB (≈103 parts at 10 GiB, S3 limit is 10 000, minimum 5 MiB except the last part), max declared size 10 GiB, both validated env vars.

**Libraries:** `@aws-sdk/client-s3@^3.x`, `@aws-sdk/s3-request-presigner@^3.x`

### phase-03-videos/TD-03

**Recommendation:** Option A (AWS SDK v3, dual endpoint) — `S3_ENDPOINT` (Compose service name) for server I/O and `S3_PUBLIC_ENDPOINT` for presigning; keys `videos/{videoId}/original{ext}` and `thumbnails/{videoId}.jpg`; single bucket created idempotently.

**Libraries:** `@aws-sdk/client-s3@^3.x`, `@aws-sdk/s3-request-presigner@^3.x`, image `pgsty/minio:RELEASE.2026-08-04T00-00-00Z`

**Revisions:** 2026-12-22 — local server image is the `pgsty/minio` community fork (upstream images not resolvable from the registries).

### phase-03-videos/TD-04

**Recommendation:** Option A — separate worker container from the same codebase (standalone Nest context, BullMQ processor); `ffprobe`/`ffmpeg` spawned directly reading an internal presigned URL (HTTP range, no local copy); thumbnail at 10 % of duration; concurrency 1.

**Libraries:** —

### phase-03-videos/TD-05

**Recommendation:** Option A — `public_id` = 11-char base64url from 8 random bytes, UNIQUE index, bounded retry on unique violation.

**Libraries:** —

### phase-03-videos/TD-06

**Recommendation:** Option A — `GET /videos/:publicId/stream|download|thumbnail` pipe the object from storage honouring `Range` (206); public, `ready` only.

**Libraries:** —

### phase-03-videos/TD-07

**Recommendation:** Option A — `draft → processing → ready | error`; queue attempts 3 with exponential backoff (5 s base); final failure sets `error` + `error_message`; enqueue failure reverts to `draft` and returns 503; job id `process-video-{videoId}`.

**Libraries:** —

### phase-03-videos/TD-08

**Recommendation:** Option A — real MinIO/Redis/FFmpeg from Compose with a dedicated test bucket and queue name; tiny real video generated with `ffmpeg -f lavfi`; unit tests mock collaborators only.

**Libraries:** —

## Inherited Decisions Detail

### phase-01-configuracao-base/TD-01

**Recommendation:** Option A (@nestjs/config) — `registerAs()` factories.

**Libraries:** `@nestjs/config@^4.x`

### phase-01-configuracao-base/TD-02

**Recommendation:** Option A (Joi) — env validation via `validationSchema`.

**Libraries:** `joi`

### phase-01-configuracao-base/TD-03

**Recommendation:** Option B (namespaced `registerAs`) — typed `ConfigType<typeof xxxConfig>` injection.

**Libraries:** —

### phase-02-auth/TD-06

**Recommendation:** Option A (class-validator + class-transformer) — DTO validation with the global `ValidationPipe` (`whitelist`, `forbidNonWhitelisted`, `transform`).

**Libraries:** `class-validator@^0.14.x`, `class-transformer@^0.5.x`

### phase-02-auth/TD-07

**Recommendation:** Option A (custom domain exception filter) — error body `{ statusCode, error, message }` with domain error codes.

**Libraries:** —

### phase-02-auth/TD-08

**Recommendation:** Option A (@nestjs/throttler) — module-level `APP_GUARD`.

**Libraries:** `@nestjs/throttler@^6.x`

## Inherited Conventions

- Config via `@nestjs/config` namespaced `registerAs` factories in `src/config/`, validated by the Joi schema in `src/config/env.validation.ts`; injected with `@Inject(xxxConfig.KEY)` / `ConfigType`. _(phase 01)_
- Every new env var must appear in the Joi schema, `.env.example` and `compose.yaml` (cross-component contract). _(phase 01, `nestjs-project/CLAUDE.md`)_
- Domain errors extend `DomainException` (`errorCode`, `httpStatus`, `message`) in `src/common/exceptions/domain.exception.ts` and are mapped by `DomainExceptionFilter`; validation errors map to `VALIDATION_ERROR`. _(phase 02)_
- Global JWT guard (`APP_GUARD` in `AuthModule`); public routes opt out with `@Public()`; the authenticated user is read with `@CurrentUser()` (`JwtPayload { sub, email }`). _(phase 02)_
- Each entity is registered in its owning module's `TypeOrmModule.forFeature`; schema changes go through versioned migrations (`src/database/migrations/`), `synchronize: false`. _(phase 01/02, `.claude/rules/nestjs-modules.md`, `typeorm-migrations.md`)_
- Layering: controller → service → repository/TypeORM; services throw domain exceptions, controllers stay thin. _(`.claude/rules/nestjs-layer-separation.md`)_
- Test suffixes: `*.spec.ts` (unit, mocks only), `*.integration-spec.ts` (real DB/services, `--runInBand`), `*.e2e-spec.ts` (supertest, `test/`). Tests clean tables with `cleanAllTables`. _(`nestjs-project/CLAUDE.md`)_
- All containers address each other by Compose service name, never `localhost`; every npm/tsc/test command runs inside the `nestjs-api` container. _(root `CLAUDE.md`)_

## Inherited Deferred Capabilities

_No inherited deferred capabilities relevant to this phase._

## Non-UI / Deferred Capabilities

| Capability | Status | Rationale | TD refs |
|------------|--------|-----------|---------|
| Video interface (upload/player screens) | deferred | The phase brief marks the video UI as out of scope; `next-frontend/` is not touched. | phase-03-videos/TD-02 (records the client handshake) |
| Visibility/publish rules on streaming | deferred | Phase 04 owns visibility; Phase 03 serves `ready` videos by unguessable `public_id`. | phase-03-videos/TD-06 |

## Testing Requirements

Refer to the `testing-guide-nestjs-project` skill for layer requirements. Phase 03 adds: pure-logic units (public-id generator, ffprobe output parser, part-count math), service units with mocks, integration tests against real PostgreSQL + MinIO + Redis + FFmpeg (storage service, queue enqueue/process, entity/migration), and e2e tests through HTTP for the full upload → process → stream → download flow and the failure path. See `progress.md` for per-SI coverage.
