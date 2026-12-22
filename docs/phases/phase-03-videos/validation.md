---
kind: phase
name: phase-03-videos
status: clean
issue_count: 0
sources_mtime:
  docs/phases/phase-03-videos/context.md: "2026-12-22T06:18:59-0300"
  docs/decisions/technical-decisions-phase-03-videos.md: "2026-12-22T06:18:28-0300"
  docs/project-plan.md: "2026-12-22T06:08:40-0300"
issues:
  - id: IC-1
    status: resolved
    summary: "TD-01 library `@nestjs/bullmq` resolves to v12, which is ESM-only; the backend is CommonJS and runs under Jest's CJS runtime"
    resolved_by: "phase-03-videos/TD-01 Revision (pin ^11) + library-refs.md"
  - id: MD-1
    status: resolved
    summary: "TD-03 names MinIO but the upstream `minio/minio` and `quay.io/minio/minio` images were not resolvable when checked; no concrete image was decided"
    resolved_by: "phase-03-videos/TD-03 Revision (pgsty/minio fork, pinned tag)"
  - id: DG-1
    status: resolved
    summary: "TD-04 puts the worker in its own container, but dev containers get `node_modules` through the bind mount after `npm install`; the worker would crash-loop on a clean clone"
    resolved_by: "plan SI-03.2 (worker command waits for node_modules) and SI-03.10 (Compose)"
  - id: AM-1
    status: resolved
    summary: "TD-06 does not say what the public stream endpoints do for non-ready videos"
    resolved_by: "phase-03-videos/TD-06 Decision text (ready only) + plan Error Catalog VIDEO_NOT_READY"
advisories:
  - id: AD-1
    summary: "context7 MCP was not available; library notes were checked against installed typings and official docs (recorded in library-refs.md)"
---

# phase-03-videos — Validation

> Produced by applying the `plan-validate` checks manually (not via slash command). Issues above were found by reading `context.md` against the decisions document and by probing the environment (registry lookups, package manifests); each was then resolved in the artifacts named in `resolved_by`.

## Findings

### Inconsistencies

- IC-1 (resolved) — ESM-only `@nestjs/bullmq@12` vs CommonJS project. Pinned to `^11`.

### Ambiguities

- AM-1 (resolved) — behaviour of public delivery endpoints for `draft`/`processing`/`error` videos. Decided: 409 `VIDEO_NOT_READY`.

### Missing Decisions

- MD-1 (resolved) — local S3 server image. `pgsty/minio` pinned.
- Capability coverage: all 9 capability bullets of Fase 03 map to at least one TD (see `context.md` → Capability Coverage).

### Dependency Gaps

- DG-1 (resolved) — worker container start order relative to dependency installation.

### Inherited Constraint Conflicts

_None._ (Docker service-name rule is honoured via the dual-endpoint decision, TD-03.)

### Unresolved Open Questions

_None._ All eight TDs are `decided`.
