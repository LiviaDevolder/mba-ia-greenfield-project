# CLAUDE.md

## Environment Startup Verification

**Default behavior:** starting the environment means starting **only infrastructure services** (database, mail, etc.) — **never** start the NestJS application server unless the user explicitly asks to run/serve the project (e.g., "rode o projeto", "suba o servidor", "run the app").

After starting infrastructure, always confirm the containers are up before proceeding:

```bash
docker compose ps   # all services must show status "running"
```

Then verify each infrastructure service is actually ready to accept connections — not just running:

- **PostgreSQL:** `docker compose exec db pg_isready -U streamtube` — expect `accepting connections`

Only start the NestJS dev server (`npm run start:dev`) when the user **explicitly** asks to run the application — never as part of "start the environment".

## Development Environment

This project runs inside Docker. Always use the container for development:

```bash
# Start containers
docker compose up -d

# Install dependencies (first time only)
docker compose exec nestjs-api npm install

# Run the dev server (watch mode)
docker compose exec nestjs-api npm run start:dev
```

`.env` is not versioned: copy `.env.example` to `.env` before the first `docker compose up` (Compose reads it too, for the MinIO root credentials). The `video-worker` container starts together with the stack; it waits for `node_modules` to exist (so run the `npm install` above on a fresh clone) and then runs `npm run start:worker`.

Services:
- `nestjs-api` — NestJS API, port `3000`
- `video-worker` — BullMQ consumer that runs FFmpeg (same image/codebase, entrypoint `src/worker/main.ts`); no port
- `db` — PostgreSQL 17, port `5432`, database `streamtube`, user/password `streamtube`
- `mailpit` — SMTP `1025`, web UI `8025`
- `minio` — S3-compatible object storage, API `9000`, console `9001` (image `pgsty/minio`, a community fork: the upstream `minio/minio` image is no longer resolvable from the public registries)
- `redis` — Redis 7 (AOF on), port `6379`, backing store of the BullMQ queue

All verification and teardown commands run on the **host machine**:

```bash
# Verify NestJS is running (expect 200 + "Hello World!")
curl http://localhost:3000

# Verify PostgreSQL is ready (runs inside the db container)
docker compose exec db pg_isready -U streamtube

# Check container logs
docker compose logs nestjs-api
docker compose logs db

# Tear down the entire environment
docker compose down
```

## Commands

**Strict rule:** every `npm`, `npx`, `node`, `tsc`, and test command runs **inside the container**, never on the host. Running on the host causes env-var divergence (`DB_HOST` resolves to `localhost` instead of the Compose service), uses a different Node version, and produces results that do not reflect what runs in CI/prod.

### Container-only commands (always prefix with `docker compose exec nestjs-api`)

```bash
npm run start:dev                        # Dev server with hot-reload
npm run build                            # Compile to dist/
npm run start:prod                       # Run compiled build

npm test                                 # Unit tests
npm run test:watch                       # Unit tests in watch mode
npm run test:cov                         # Coverage report
npm run test:e2e                         # End-to-end tests (script already uses --runInBand)
npm run start:worker                     # Video worker (what the video-worker service runs)
./scripts/smoke-video-flow.sh            # HOST: full upload -> worker -> stream flow against the running stack

npx tsc --noEmit                         # Type-check (required before declaring a task done)
npm run lint                             # ESLint with auto-fix
npm run format                           # Prettier formatting
```

### Host-only commands (Docker / connectivity probes)

```bash
docker compose ps
docker compose logs nestjs-api
docker compose exec db pg_isready -U streamtube
curl http://localhost:3000
```

### Test execution

Integration and e2e suites share a single test database. They **must** be run with `--runInBand`:

```bash
docker compose exec nestjs-api npm test -- --runInBand
docker compose exec nestjs-api npm run test:e2e   # already configured
```

Parallel execution causes FK violations, deadlocks, and cross-suite contamination because suites truncate or seed shared tables concurrently.

Jest may report "did not exit one second after the test run" because some suites leave handles open (mailer/DB/Redis connections); when running unattended add `--forceExit`, e.g. `npm test -- --runInBand --forceExit`.

During active development, run only the tests related to the file being changed (`npm test -- path/to/file.spec.ts`). Before declaring a task done, run the full suite — see the global `CLAUDE.md` → "Definition of Done (Technical)".

## Long-running Processes

Commands that never exit (dev server, watch modes) must be run in background in the Bash tool — otherwise the agent blocks indefinitely waiting for the process to return.

This applies to: `start:dev`, `start:prod`, `test:watch`, and any other persistent process.

## Test Type Selection

Choose the suffix by what the test really does, not by where the code under test lives. The suffix is a contract that drives Jest config (`testRegex`, parallelism), CI steps, and reader expectations.

| Suffix                  | Purpose                                                              | DB / external I/O | Location                     |
|-------------------------|----------------------------------------------------------------------|-------------------|------------------------------|
| `*.spec.ts`             | **Unit** — pure logic, all collaborators mocked                      | Forbidden         | Next to the source file      |
| `*.integration-spec.ts` | **Integration** — exercises real DB, real repositories, real modules | Required          | Next to the source file      |
| `*.e2e-spec.ts`         | **End-to-end** — full HTTP cycle via `supertest`                     | Required          | `nestjs-project/test/`       |

A test that constructs a `TypeOrmModule.forRoot`, opens a connection, or hits the `db` service **must** be `*.integration-spec.ts`, never `*.spec.ts`. A test that boots the full Nest application and makes HTTP calls **must** be `*.e2e-spec.ts`.

Conventions for **how to write** each kind of test (mocking patterns, AAA structure, override strategies for global guards, etc.) live in `.claude/rules/nestjs-testing.md` and load when you edit a test file.

## Jest Configuration

These settings are required in `package.json` (jest config) and `test/jest-e2e.json` for the project's tests to work correctly:

- `setupFiles: ["dotenv/config"]` — without this, `.env` is not loaded inside the Jest process. `DB_HOST`, `JWT_SECRET`, etc. fall back to undefined or to the host's `localhost`, breaking container-to-container DNS.
- `testRegex: '.*\\.(spec|integration-spec)\\.ts$'` — covers both unit (`*.spec.ts`) and integration (`*.integration-spec.ts`) suffixes.

Do not add new test-file suffixes; if a new test type is needed, update the regex deliberately.

## Environment File Conventions

`.env` is parsed by both Docker Compose and `dotenv` — values containing shell-special characters (`<`, `>`, `|`, `&`, spaces) **must be quoted** or rewritten:

```dotenv
# Wrong — the unquoted angle brackets are shell redirection syntax and break parsing
MAIL_FROM=StreamTube <noreply@streamtube.local>

# Right — quote the value
MAIL_FROM="StreamTube <noreply@streamtube.local>"
```

Whenever possible, prefer storing only the bare address in `.env` and composing display names in code (e.g., in `mail.config.ts`) so the file stays shell-safe.

## Build Assets

`tsc` (and therefore `nest build`) only emits compiled `.ts` files to `dist/`. Any non-TypeScript runtime asset — Handlebars templates (`.hbs`), JSON fixtures, static config files, etc. — must be declared in `nest-cli.json` under `compilerOptions.assets` (with `watchAssets: true` for dev). Without that, the file exists in `src/` but is missing in `dist/` and runtime fails only after build.

## Architecture

NestJS with standard module structure. Source lives in `src/`, compiled output in `dist/`.

- Each domain feature gets its own module (e.g., `UsersModule`, `VideosModule`) registered in `AppModule`
- Controllers handle HTTP routing; Services hold business logic; both are scoped to their module

## Code Conventions

- **TypeScript:** `nodenext` module resolution, `ES2023` target, `strictNullChecks` on, `noImplicitAny` off
- **Decorators:** `emitDecoratorMetadata` + `experimentalDecorators` enabled — required for NestJS DI
- **Prettier:** single quotes, trailing commas everywhere
- **ESLint:** `no-explicit-any` allowed; `no-floating-promises` and `no-unsafe-argument` are warnings

## REST Conventions

This is a RESTful API. All endpoints must follow standard REST conventions — correct HTTP methods, proper status codes, plural resource nouns, and consistent URL structure. Details are enforced via rules on controller files.

## Videos (Phase 03)

Plan: `docs/phases/phase-03-videos/phase-03-videos.md`; decisions: `docs/decisions/technical-decisions-phase-03-videos.md`.

**Flow.** The API never carries video bytes. `POST /videos` pre-registers a `draft` and opens an S3 multipart upload; the client PUTs each part straight to MinIO through presigned URLs; `POST /videos/:publicId/upload/complete` completes the upload, sets `processing` and enqueues a BullMQ job; the `video-worker` runs `ffprobe` (duration/metadata) and `ffmpeg` (JPEG thumbnail at 10 % of the duration) reading the object by HTTP range, then sets `ready`. After the retry policy (3 attempts, exponential backoff from 5 s) is exhausted, or immediately for a corrupt/no-video file, the video becomes `error` with `error_message`.

**Status cycle:** `draft → processing → ready | error` (`src/videos/video-status.enum.ts`). If the enqueue fails on `complete`, the video goes back to `draft` and the API answers 503 `VIDEO_QUEUE_UNAVAILABLE` (calling `complete` again is safe).

**Endpoints** (`src/videos/videos.controller.ts`, `src/videos/video-delivery.controller.ts`; `:publicId` is the unique 11-character public id):

| Method and path | Auth | Purpose |
|---|---|---|
| `POST /videos` | JWT | Create draft + multipart upload (body: `filename`, `contentType` `video/*`, `sizeBytes` ≤ 10 GiB, optional `title`) |
| `GET /videos`, `GET /videos/:publicId` | JWT, owner | List / detail with status, metadata and URLs |
| `POST /videos/:publicId/upload/parts` | JWT, owner | Presigned PUT URLs for part numbers |
| `GET /videos/:publicId/upload/parts` | JWT, owner | Parts already in storage (resume) |
| `POST /videos/:publicId/upload/complete` | JWT, owner | 202, `draft → processing` |
| `DELETE /videos/:publicId/upload` | JWT, owner | Abort a draft upload |
| `GET /videos/:publicId/stream` | public | Stream with HTTP `Range` (200/206/416), `ready` only |
| `GET /videos/:publicId/download` | public | Same payload with `Content-Disposition: attachment` |
| `GET /videos/:publicId/thumbnail` | public | JPEG |

Delivery endpoints and part presigning use `@SkipThrottle()` (the global 10 req/min limit would break range requests). Visibility/publish rules belong to Phase 04; until then any `ready` video is reachable by its unguessable `publicId`.

**Code map.** `src/videos/` (entity, DTOs, `VideosService`, `VideoDeliveryService`, controllers, `public-id.util.ts`), `src/storage/` (`StorageService` — the only place that talks to S3), `src/worker/` (`VideoProcessingModule` = processor + `MediaService`; `WorkerModule`/`main.ts` = standalone process; `probe-parser.ts` = pure ffprobe parsing), migration `src/database/migrations/*-CreateVideos.ts`, domain errors in `src/common/exceptions/domain.exception.ts`.

**Storage endpoints.** `S3_ENDPOINT` (Compose name, `http://minio:9000`) is used for all server-side I/O; `S3_PUBLIC_ENDPOINT` (`http://localhost:9000`) is only used to sign the presigned upload URLs, because a presigned URL is bound to the host the client will call. Bucket `S3_BUCKET` is created at startup if missing. Keys: `videos/{videoId}/original{ext}`, `thumbnails/{videoId}.jpg`.

**Env vars** (validated in `src/config/env.validation.ts`, defaults in `.env.example`): `S3_ENDPOINT`, `S3_PUBLIC_ENDPOINT`, `S3_REGION`, `S3_ACCESS_KEY`, `S3_SECRET_KEY`, `S3_BUCKET`, `REDIS_HOST`, `REDIS_PORT`, `VIDEO_QUEUE_NAME`, `VIDEO_MAX_SIZE_BYTES` (10 GiB), `VIDEO_UPLOAD_PART_SIZE_BYTES` (100 MiB; S3 minimum 5 MiB), `VIDEO_PRESIGN_TTL_SECONDS`, `VIDEO_PROCESS_ATTEMPTS`, `VIDEO_PROCESS_BACKOFF_MS`, `VIDEO_WORKER_CONCURRENCY`. The queue name is read at module load (`@Processor`/`@InjectQueue` need a static name).

**Testing the pipeline.** Tests use the real stack from Compose (no mocks for MinIO/Redis/FFmpeg). `test/setup-test-env.ts` (loaded by both Jest configs) points tests at the bucket `<S3_BUCKET>-test` and the queue `video-processing-test`, so they never touch the dev bucket or the queue consumed by the `video-worker` container. `test/helpers/videos-test-app.ts` boots the app, generates a real MP4 with FFmpeg and drives the multipart client flow; `test/videos.e2e-spec.ts` consumes jobs in-process through `VideoProcessingModule`. Unit-level mocks are limited to `videos.service.spec.ts`.

**Known limits.** No reconciler for a crash between "mark processing" and "enqueue"; abandoned multipart uploads (draft never aborted) are not garbage-collected; no re-processing endpoint for `error` videos; the 10 GiB path is validated by plan/limits and by multi-part tests with small files, not by uploading 10 GiB.
