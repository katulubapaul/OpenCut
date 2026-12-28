# Implementation Plan

## Overview

Implement the focused OpenCut MVP as a local-first TypeScript workspace. Build the pure editing domain and persistence boundary first, then add media processing, preview, transcripts, AI planning, MCP controls, layout variants, rendering, recovery, and end-to-end verification. Each property-based test maps to exactly one correctness property in the design.

## Tasks

### 1. Establish the Workspace and Shared Contracts

- [x] 1.1 Create the TypeScript workspace for the editor web app, local service, workers, shared packages, linting, formatting, type checking, and non-watch test commands.
  - _Requirements: 1.1, 9.2_

- [x] 1.2 Define versioned runtime schemas for Project snapshots, assets, Tracks, Clips, commands, transcripts, plans, Tool Calls, jobs, API requests, and WebSocket events.
  - _Requirements: 1.1, 2.1, 3.1, 4.1, 5.3, 8.3_

- [x] 1.3 Add deterministic media fixtures, Project builders, fake clocks, recording transports, and `fast-check` generators shared by unit, property, integration, and smoke tests.
  - _Requirements: 1.2, 2.2, 3.4, 5.5, 8.7, 8.8_

- [x] 1.4 Add SQLite migration infrastructure, project-directory conventions, schema-version checks, and separate temporary, proxy, snapshot, and render output roots.
  - _Requirements: 1.1, 1.5, 8.5, 9.1, 9.2_

### 2. Implement the Non-Destructive Timeline Core

- [x] 2.1 Implement immutable Project, Source Asset, Timeline variant, Track, Clip, half-open time-range, and integer-microsecond domain models with invariant validation.
  - _Requirements: 1.3, 2.1, 2.2, 6.1_

- [x] 2.2 Implement command validation and reducers for add, trim, split, move, duplicate, delete, caption update, range removal, layout, aspect-ratio, and variant operations.
  - _Requirements: 2.1, 2.2, 3.3, 3.5, 6.1, 6.2, 6.3_

- [x] 2.3 Implement revision checks, idempotency keys, preview invalidations, canonical Track ordering, and stable domain error codes.
  - _Requirements: 2.3, 2.6, 4.7_

- [x] 2.4 Implement Edit History entries, history cursors, undo, redo, branch truncation after new edits, and normalized snapshot comparison.
  - _Requirements: 2.4, 2.5, 4.6_

- [x] 2.5 Write and run the PBT for Design Property 1, Source Assets Remain Immutable.
  - _Requirements: 1.3, 2.1, 2.2_

- [x] 2.6 Write and run the PBT for Design Property 2, Edit History Round Trip.
  - _Requirements: 2.4, 2.5_

### 3. Build the Local Service and Editor Shell

- [x] 3.1 Implement a loopback-only local service with a per-launch session token, origin validation, request schemas, path canonicalization, structured errors, and graceful shutdown.
  - _Requirements: 9.2, 10.1_

- [x] 3.2 Implement Project creation, loading, command, undo, redo, and explicit-save APIs with transactional SQLite repositories and outbox-backed WebSocket events.
  - _Requirements: 1.1, 2.4, 2.5, 2.6, 9.2_

- [x] 3.3 Build the React application shell, Project browser, central client store, service client, reconnecting event client, loading and error states, and core command registry.
  - _Requirements: 1.1, 2.6, 10.4, 10.5_

- [x] 3.4 Checkpoint: run workspace linting, type checks, migrations, unit tests, Timeline property tests, and a create-edit-save-reopen service integration test.
  - _Requirements: 1.1, 2.1, 2.2, 2.4, 2.5, 9.2_

### 4. Add Media Ingest and Background Processing

- [x] 4.1 Implement Source Asset import, fingerprinting, FFprobe inspection, supported-format validation, immutable source registration, and actionable rejection diagnostics.
  - _Requirements: 1.2, 1.3, 1.4_

- [x] 4.2 Implement the persistent media job queue and isolated worker process for proxies, thumbnails, waveforms, audio extraction, progress, cancellation, and retry.
  - _Requirements: 1.5, 7.3_

- [x] 4.3 Implement secure FFmpeg and FFprobe process adapters that use argument arrays, minimal environments, bounded paths, cancellation, and redacted diagnostics.
  - _Requirements: 1.4, 1.5, 8.4, 8.6_

- [x] 4.4 Add integration tests for supported, unsupported, corrupt, and missing media; source-byte preservation; proxy fallback; worker failure; and path-boundary rejection.
  - _Requirements: 1.2, 1.3, 1.4, 1.5, 7.4_

### 5. Build Timeline Editing and Preview

- [x] 5.1 Build the media bin and multitrack Timeline UI with add, select, drag, trim, split, move, duplicate, delete, zoom, scroll, snapping, and playhead controls.
  - _Requirements: 2.1, 2.2, 2.3_

- [x] 5.2 Implement the Preview Engine with WebCodecs capability detection, browser-media fallback, worker-based decode scheduling, ordered canvas composition, audio-clock synchronization, and Caption rendering.
  - _Requirements: 2.3, 2.6, 7.1, 7.2_
  - Note: Preview currently always uses the media-element path. The WebCodecs decoder needs an MP4 demuxer (for example mp4box.js); the capability detection, decode scheduler, and worker protocol are in place for it.

- [x] 5.3 Connect optimistic reversible commands, authoritative revision reconciliation, undo and redo controls, keyboard commands, and visible unavailable-asset markers.
  - _Requirements: 2.4, 2.5, 2.6, 7.4, 10.4_

- [x] 5.4 Add Preview integration tests for playhead start, Track ordering, audio/video/Caption timing tolerance, invalidation, quality fallback, dropped-frame reporting, and missing assets.
  - _Requirements: 2.3, 2.6, 7.1, 7.2, 7.3, 7.4_
  - Note: `apps/editor-web/src/integration/preview.browser.test.ts` runs only when FFmpeg is on PATH and Chromium is available (set `OPENCUT_CHROMIUM_PATH`).

### 6. Implement Transcripts and Captions

- [x] 6.1 Implement transcription provider interfaces, minimum-context consent records, audio extraction requests, normalized word timing, partial-result storage, and failed-range diagnostics.
  - _Requirements: 3.1, 3.6, 10.1, 10.2_

- [x] 6.2 Build the Transcript panel with synchronized selection, playhead navigation, range-removal proposals, approval, ripple removal, and gap closure.
  - _Requirements: 3.2, 3.3, 10.4_

- [x] 6.3 Implement Caption generation, grouping rules, Caption Tracks, independent text and timing edits, style controls, Preview invalidation, and Transcript preservation.
  - _Requirements: 3.4, 3.5, 10.4_

- [x] 6.4 Write and run the PBT for Design Property 3, Transcript Range Mapping and Ripple Removal.
  - _Requirements: 3.2, 3.3_

- [x] 6.5 Write and run the PBT for Design Property 4, Caption Timing Is Contained by Transcript Timing.
  - _Requirements: 3.4_

### 7. Implement the AI Editing Agent

- [x] 7.1 Implement provider-neutral AI interfaces, first-transfer disclosure, context minimization, structured Edit Plan parsing, schema validation, semantic validation, and unsupported-request errors.
  - _Requirements: 4.1, 4.2, 4.7, 10.1, 10.2_

- [x] 7.2 Implement Education Edit proposal builders for silence and filler removal, jump cuts, chapter markers, title cards, Caption styling, emphasis overlays, and B-roll search suggestions.
  - _Requirements: 4.1, 4.2_

- [x] 7.3 Build the Edit Plan drawer with affected ranges, reasons, per-item approve and reject actions, stale-revision handling, status feedback, and application through the normal command pipeline.
  - _Requirements: 4.2, 4.3, 4.4, 4.5, 4.6, 10.6_

- [x] 7.4 Write and run the PBT for Design Property 5, AI Decisions Apply Exactly the Approved Subset.
  - _Requirements: 4.3, 4.4, 4.5, 4.6_

- [x] 7.5 Write and run the PBT for Design Property 6, AI Mutations Are Plan-Gated and Explainable.
  - _Requirements: 4.1, 4.2_

### 8. Add MCP Connectivity and Approval Controls

- [x] 8.1 Implement the MCP Server Registry with local stdio and remote HTTPS transports, project-scoped consent, operating-system secret references, connection lifecycle, and tool discovery.
  - _Requirements: 5.1, 5.2, 5.8_

- [x] 8.2 Build MCP Server settings and activity UI for consent, discovered tool names and purposes, enablement, revocation, proposed inputs, risk, decisions, and current status.
  - _Requirements: 5.1, 5.2, 5.3, 10.3, 10.6_

- [x] 8.3 Implement Tool Call risk classification, state transitions, Sensitive Tool Call Approval Gates, exact-input execution, timeout handling, cancellation, revocation, dependency blocking, and recursive redaction.
  - _Requirements: 5.3, 5.4, 5.5, 5.6, 5.7, 5.8, 10.3_

- [x] 8.4 Write and run the PBT for Design Property 7, MCP Invocation Matches Authorization.
  - _Requirements: 5.3, 5.4, 5.5, 5.6_

- [x] 8.5 Write and run the PBT for Design Property 8, MCP Failure Is Atomic.
  - _Requirements: 5.7_

- [x] 8.6 Write and run the PBT for Design Property 9, Credentials Never Enter Disclosable Records.
  - _Requirements: 5.8_

- [x] 8.7 Write and run the PBT for Design Property 11, External Transfer Requires Current Authorization.
  - _Requirements: 10.1, 10.3_

- [x] 8.8 Checkpoint: run AI and MCP unit, property, integration, redaction, timeout, denial, revocation, and stale-plan tests with fake providers and fake MCP Servers.
  - _Requirements: 4.1, 4.3, 4.4, 4.5, 5.1, 5.4, 5.5, 5.6, 5.7, 5.8, 10.1, 10.2, 10.3_

### 9. Add YouTube and TikTok Layout Variants

- [x] 9.1 Implement editable 16:9 and 9:16 Timeline variants, aspect-ratio canvas changes, structural sharing, and horizontal and vertical Layout Templates.
  - _Requirements: 6.1, 6.2, 6.3_

- [x] 9.2 Add YouTube and TikTok Safe Zone overlays, subject designation, automatic-reframing integration, and flagged Timeline ranges when subject tracking fails.
  - _Requirements: 6.4, 6.5, 6.6_

- [x] 9.3 Write and run the PBT for Design Property 10, Aspect-Ratio Conversion Preserves Timing and Origin.
  - _Requirements: 6.1, 6.3_

### 10. Implement Render Jobs and Platform Exports

- [x] 10.1 Implement normalized render-graph compilation for source ranges, trims, transforms, overlays, Captions, audio mixing, and encoding with cycle, asset, dimension, and path validation.
  - _Requirements: 2.3, 3.5, 6.2, 8.2_

- [x] 10.2 Implement the isolated Render Worker, persistent Render Job queue, pinned Project revisions, progress events, cancellation escalation, temporary-output cleanup, and output probing.
  - _Requirements: 8.2, 8.3, 8.4, 8.5, 8.6_

- [x] 10.3 Build the export panel and YouTube and TikTok MP4 presets with displayed dimensions, Aspect Ratio, frame rate, format, destination, progress, completion, and actionable failure states.
  - _Requirements: 8.1, 8.3, 8.5, 8.6, 8.7, 8.8, 10.4_

- [x] 10.4 Add golden-frame, synchronization, cancellation-race, worker-crash, disk-full, missing-asset, and output-probe tests for both platform presets.
  - _Requirements: 7.2, 8.4, 8.5, 8.6, 8.7, 8.8_

### 11. Complete Autosave and Recovery

- [x] 11.1 Implement explicit save and inactivity-based Autosave Snapshots with checksums, schema versions, atomic writes, retention, and visible save status.
  - _Requirements: 9.1, 9.2_

- [x] 11.2 Implement clean-shutdown markers, unexpected-session detection, newest-valid-snapshot selection, corrupt-snapshot fallback, command replay, and recovery messaging.
  - _Requirements: 9.3, 9.4_

- [x] 11.3 Add fake-clock, interrupted-write, corrupt-snapshot, interrupted-migration, command-replay, and explicit-save integration tests.
  - _Requirements: 9.1, 9.2, 9.3, 9.4_

### 12. Finish Accessibility and Operation Feedback

- [x] 12.1 Add visible and assistive status mappings for AI plans, Tool Calls, media jobs, autosave, and Render Jobs; add semantic labels, focus management, and keyboard access for every core workflow.
  - _Requirements: 8.3, 9.2, 10.4, 10.5, 10.6_

- [x] 12.2 Write and run the PBT for Design Property 12, Operation Status Mapping Is Total.
  - _Requirements: 10.6_

- [x] 12.3 Add automated accessibility scans and keyboard-only browser tests for Timeline, Preview, Transcript, Caption, approval, save, recovery, and export workflows.
  - _Requirements: 10.4, 10.5, 10.6_

### 13. Integrate and Verify the Focused MVP

- [x] 13.1 Implement the end-to-end fixture workflow covering import, proxy creation, Timeline edits, transcription, Caption edits, selective AI approval, an approved MCP lookup, variant creation, save and reopen, and both exports.
  - _Requirements: 1.2, 1.5, 2.2, 3.1, 3.4, 4.4, 5.6, 6.3, 8.7, 8.8, 9.2_

- [x] 13.2 Add security regression tests for loopback binding, session and origin checks, path traversal, shell-character filenames, malicious AI output, malicious MCP metadata and results, secret reflection, denied transfer, and post-revocation calls.
  - _Requirements: 1.3, 4.7, 5.5, 5.8, 10.1, 10.2, 10.3_

- [ ] 13.3 Final checkpoint: run formatting, linting, type checks, migrations from a clean database, all unit and property tests, worker and browser integration tests, accessibility checks, and YouTube and TikTok smoke renders; record any platform-specific limitations.
  - _Requirements: 1.1, 1.2, 1.3, 1.4, 1.5, 2.1, 2.2, 2.3, 2.4, 2.5, 2.6, 3.1, 3.2, 3.3, 3.4, 3.5, 3.6, 4.1, 4.2, 4.3, 4.4, 4.5, 4.6, 4.7, 5.1, 5.2, 5.3, 5.4, 5.5, 5.6, 5.7, 5.8, 6.1, 6.2, 6.3, 6.4, 6.5, 6.6, 7.1, 7.2, 7.3, 7.4, 8.1, 8.2, 8.3, 8.4, 8.5, 8.6, 8.7, 8.8, 9.1, 9.2, 9.3, 9.4, 10.1, 10.2, 10.3, 10.4, 10.5, 10.6_

## Notes

- Property-based test tasks are labeled `PBT` and map one-to-one to the twelve correctness properties in the design.
- The task plan implements only the focused MVP. Collaboration, direct social publishing, analytics, a plugin marketplace, advanced compositing, and mobile editing remain out of scope.
- Implementation must stop at each checkpoint until the preceding validation commands pass or the failure is documented and resolved.

## Task Dependency Graph

```json
{
  "waves": [
    { "id": 0, "tasks": ["1.1", "1.2", "1.3", "1.4"] },
    { "id": 1, "tasks": ["2.1", "2.2", "2.3", "2.4", "2.5", "2.6"] },
    { "id": 2, "tasks": ["3.1", "3.2", "3.3", "3.4"] },
    { "id": 3, "tasks": ["4.1", "4.2", "4.3", "4.4", "11.1", "11.2", "11.3"] },
    { "id": 4, "tasks": ["5.1", "5.2", "5.3", "5.4", "6.1", "6.2", "6.3", "6.4", "6.5"] },
    { "id": 5, "tasks": ["7.1", "7.2", "7.3", "7.4", "7.5", "8.1", "8.2", "8.3", "8.4", "8.5", "8.6", "8.7"] },
    { "id": 6, "tasks": ["8.8", "9.1", "9.2", "9.3", "12.1", "12.2"] },
    { "id": 7, "tasks": ["10.1", "10.2", "10.3", "10.4", "12.3"] },
    { "id": 8, "tasks": ["13.1", "13.2", "13.3"] }
  ]
}
```
