# Design Document

## Overview

OpenCut will be a local-first, desktop-class web application for single-creator educational video editing. A browser interface provides timeline, transcript, caption, layout, AI-plan, MCP-approval, and export workflows. A local application service owns project storage, media processing, AI-provider access, MCP connections, and background render jobs.

The focused MVP supports one active creator and one local machine. It keeps original media on that machine unless the Creator explicitly starts an AI or MCP operation that requires content transfer. The design leaves clear adapters for future cloud storage, collaboration, and managed rendering without including those capabilities in the MVP.

### Goals

- Deliver non-destructive multitrack editing with responsive preview and reversible commands.
- Make transcript and caption editing first-class workflows.
- Constrain AI output to inspectable, typed editing operations.
- Give the Creator item-level control over AI edits and sensitive MCP calls.
- Produce reusable horizontal 16:9 and vertical 9:16 variants.
- Render reliable MP4 outputs through an isolated background worker.
- Preserve projects through autosave, snapshots, and crash recovery.

### Non-Goals

- Real-time collaboration or shared cloud projects.
- Direct publishing to social platforms.
- Analytics, content scheduling, or account management for social platforms.
- A public plugin marketplace.
- Advanced color grading, motion graphics, masking, or arbitrary compositing graphs.
- Mobile editing.

## Key Decisions

### Local-First Application Boundary

The MVP runs a TypeScript application service on the Creator's computer and opens a Chromium-class browser interface on a loopback address. This boundary provides filesystem access, background processes, local MCP stdio connections, and secure credential storage without requiring source-media upload. The service binds only to loopback and requires a random per-launch session token.

### Shared TypeScript Domain Model

The editor interface, application service, and workers share versioned TypeScript contracts. A framework-neutral `timeline-core` package owns immutable project reduction, command validation, interval arithmetic, undo/redo, variant creation, and render-graph compilation. Keeping this logic outside React and transport handlers makes it deterministic and property-testable.

### Command-Based Editing

Every persistent edit is a typed `EditCommand`. The application service validates a command against the current project revision, applies it through the domain reducer, appends it to the Edit History, and emits a new revision. Commands carry an idempotency key. This prevents duplicate mutations after retries and gives AI plans the same execution path as manual edits.

### Two Media Paths

Preview and final rendering use the same normalized Timeline model but different execution paths:

- The preview path uses WebCodecs where supported, browser media elements as a fallback, Web Workers, and an `OffscreenCanvas` compositor. Proxy Media limits decode cost.
- The render path compiles the Timeline into a validated render graph and executes FFmpeg in a separate worker process. FFmpeg receives an argument array rather than a shell command string.

Golden-frame and synchronization tests will detect differences between the two paths.

### Constrained AI Editing

The AI Editing Agent cannot execute code or mutate projects directly. An AI provider returns an `EditPlanDraft` that must conform to a strict schema containing only supported `EditCommand` proposals. The orchestrator validates asset references, ranges, preconditions, reasons, and risk metadata before exposing an Edit Plan. Only individually approved plan items enter the normal command pipeline.

### MCP as an Explicit Trust Boundary

The MCP Host supports local stdio and remote HTTPS transports through the official TypeScript MCP client. Server configuration, capability discovery, consent, tool-call proposals, approvals, transport execution, and redacted audit events remain separate. Sensitive Tool Calls always stop at an Approval Gate. Credentials are resolved from the operating-system secret store only at connection time and never enter project data or logs.

## Architecture

```mermaid
flowchart LR
    Creator[Creator] --> UI[React Editor UI]
    UI -->|REST commands| API[Local Application Service]
    API -->|WebSocket events| UI

    UI --> Preview[Preview Engine]
    Preview --> Decode[WebCodecs / Media Fallback]
    Preview --> Canvas[OffscreenCanvas Compositor]

    API --> Core[Timeline Core]
    API --> Store[(SQLite + Project Directory)]
    API --> MediaQ[Media Job Queue]
    MediaQ --> MediaWorker[Media Worker]
    MediaWorker --> FFmpeg[FFmpeg / ffprobe]

    API --> AI[AI Orchestrator]
    AI --> AIProvider[AI Provider Adapter]
    AI --> Speech[Transcription Adapter]
    AI --> MCP[MCP Host]
    MCP --> LocalMCP[Local MCP Server]
    MCP --> RemoteMCP[Remote MCP Server]

    API --> RenderQ[Render Job Queue]
    RenderQ --> RenderWorker[Render Worker]
    RenderWorker --> FFmpeg
```

### Runtime and Repository Shape

```text
apps/
  editor-web/           React and TypeScript browser application
  local-service/        Node.js and TypeScript REST/WebSocket service
workers/
  media-worker/         Probe, proxy, thumbnail, waveform, and transcription jobs
  render-worker/        Render-graph execution and output verification
packages/
  contracts/            Versioned request, event, and persisted-data schemas
  timeline-core/        Immutable reducer, interval logic, history, and variants
  preview-engine/       Decode scheduling and canvas composition
  ai-orchestrator/      Provider adapters, plan validation, and decisions
  mcp-host/             Server registry, consent, calls, approvals, and redaction
  render-graph/         Timeline-to-render-graph compiler
  test-fixtures/        Small deterministic media and project fixtures
```

A package manager workspace coordinates builds. Runtime validation uses schema definitions shared by API boundaries and persisted records. Database migrations and project-schema migrations are versioned separately.

## Components and Interfaces

### Editor UI

The React interface is divided into project browser, media bin, preview monitor, multitrack timeline, transcript panel, caption inspector, AI plan drawer, MCP activity panel, and export panel. A central client store holds the current immutable `ProjectSnapshot`, selection, playhead, preview status, and pending operations.

The UI uses optimistic updates only for reversible local commands. It reconciles every command against the authoritative revision returned by the service. AI decisions, MCP calls, saves, and render jobs remain pessimistic because they cross trust or process boundaries.

Core keyboard operations use command IDs rather than component-specific handlers. This supports keyboard shortcuts, menus, accessible labels, and future shortcut customization through one command registry.

### Timeline Core

`timeline-core` exposes pure interfaces:

```ts
type ProjectRevision = number;
type TimeUs = number;

interface CommandEnvelope {
  id: string;
  idempotencyKey: string;
  expectedRevision: ProjectRevision;
  actor: "creator" | "ai";
  command: EditCommand;
}

type EditCommand =
  | AddClipCommand
  | TrimClipCommand
  | SplitClipCommand
  | MoveClipCommand
  | DuplicateClipCommand
  | DeleteClipCommand
  | RemoveTimelineRangeCommand
  | UpdateCaptionCommand
  | SetAspectRatioCommand
  | ApplyLayoutTemplateCommand
  | CreateVariantCommand;

interface ApplyResult {
  snapshot: ProjectSnapshot;
  historyEntry: HistoryEntry;
  invalidations: PreviewInvalidation[];
}

function validateCommand(
  snapshot: ProjectSnapshot,
  envelope: CommandEnvelope
): ValidationResult;

function applyCommand(
  snapshot: ProjectSnapshot,
  envelope: CommandEnvelope
): ApplyResult;

function undo(snapshot: ProjectSnapshot): ProjectSnapshot;
function redo(snapshot: ProjectSnapshot): ProjectSnapshot;
```

Time uses integer microseconds. Floating-point frame times are not stored in project state. Commands reject negative durations, references to missing assets, invalid track types, and ranges outside clip bounds.

### Preview Engine

The Preview Engine receives a read-only `ProjectSnapshot` and a `PreviewRequest` containing playhead time, viewport, quality, and active variant. It schedules decode work ahead of the playhead, composites visible video and graphics by track order, mixes audio, and renders captions from the same timing model.

A monotonic audio clock is the playback authority. Video and caption presentation follows that clock. The engine records dropped frames and decode pressure. If pressure crosses a configured threshold, the UI offers a lower proxy or preview resolution without changing export settings.

### Media Worker

The Media Worker performs these jobs:

- Probe media streams and validate Supported Media.
- Calculate source fingerprints without modifying source files.
- Create Proxy Media, thumbnails, and audio waveforms.
- Extract audio for transcription when approved.
- Verify that required assets remain available.

Jobs use normalized absolute paths that must remain inside the project media roots. Worker processes receive argument arrays, restricted environment variables, and explicit output paths. The application service never interpolates asset names into shell strings.

### Transcript and Caption Service

The transcription adapter accepts an audio reference and a disclosure/consent record. It returns normalized transcript segments with word-level timing when the selected provider supports it. Provider-specific output is converted into integer-microsecond intervals.

Transcript removal first creates a `RemoveTimelineRangeCommand` proposal. Approval applies the command to all ripple-enabled tracks and closes the gap. Caption generation groups transcript words by duration, reading rate, punctuation, and line length. Caption text and timing are copied into independently editable Caption Clips, preserving the Transcript.

### AI Orchestrator

```ts
interface EditPlanItem {
  id: string;
  summary: string;
  reason: string;
  affectedRange: TimeRange | null;
  command: EditCommand;
  preconditionRevision: ProjectRevision;
  decision: "pending" | "approved" | "rejected";
}

interface EditPlan {
  id: string;
  request: string;
  status: "draft" | "ready" | "partially_applied" | "applied" | "cancelled";
  items: EditPlanItem[];
  providerMetadata: RedactedProviderMetadata;
}
```

The orchestrator supplies the provider only the minimum selected context: requested transcript ranges, low-resolution frames, project structure, or tool results. Provider output passes schema validation and semantic validation. Each item records the revision against which it was proposed. If the project revision changes before approval, the item is revalidated or marked stale rather than silently applied.

Supported MVP Education Edits include silence and filler-word removal proposals, jump-cut proposals, chapter markers, title cards, caption generation and styling, emphasis overlays, and B-roll search suggestions. AI-generated assets and unsupported arbitrary effects are deferred.

### MCP Host

```ts
type ToolRisk = "read_only" | "external_write" | "upload" | "purchase" | "publish";

type ToolCallStatus =
  | "proposed"
  | "awaiting_approval"
  | "approved"
  | "denied"
  | "running"
  | "succeeded"
  | "failed";

interface ToolCallRecord {
  id: string;
  serverId: string;
  toolName: string;
  purpose: string;
  redactedInputs: unknown;
  risk: ToolRisk;
  status: ToolCallStatus;
  dependentPlanItemIds: string[];
}
```

The Server Registry stores transport configuration and consent state but stores only secret references. The Discovery Service obtains tool schemas and declared descriptions. The Risk Classifier applies a local policy to tool metadata and proposed inputs. The Call Coordinator creates the record, shows the proposal, enforces approval, resolves credentials, invokes the exact approved tool and inputs, redacts outputs for logging, and releases dependent plan items only after success.

Revocation closes active transport sessions and marks the server unavailable. New and queued calls fail closed. Calls already running receive cancellation when the transport supports it, but no dependent project command commits after revocation.

### Persistence and Recovery

SQLite stores projects, revisions, commands, snapshots, jobs, plan metadata, MCP consent, and redacted call records. Large Source Assets, proxies, thumbnails, waveforms, and rendered outputs remain in a project directory. Credentials remain in the operating-system secret store.

A project transaction writes the command, updated project revision, and outbox event atomically. The WebSocket publisher drains the outbox after commit. Autosave writes a checksummed snapshot after the configured inactivity interval. Startup marks a previous unclean shutdown and offers the newest snapshot whose checksum and schema version validate. Older valid snapshots remain until retention cleanup.

### Render Graph and Worker

The compiler converts an immutable Project revision and selected variant into a normalized directed acyclic render graph. Nodes represent source ranges, trims, scaling, cropping, overlays, caption rendering, audio mixing, transitions supported by the MVP, and encoding. Validation rejects cycles, missing assets, unsupported encoders, invalid dimensions, and output paths outside the render directory.

A Render Job pins its Project revision and variant at creation. Later edits do not alter the running job. The Render Worker reports phase, processed duration, estimated completion, and diagnostics. Cancellation sends a graceful termination request, then terminates the isolated worker after a timeout. A media probe verifies dimensions, duration, streams, and codec before the job becomes `completed`.

### Application API

Representative endpoints are:

```text
POST   /api/projects
POST   /api/projects/:projectId/assets
POST   /api/projects/:projectId/commands
POST   /api/projects/:projectId/history/undo
POST   /api/projects/:projectId/history/redo
POST   /api/projects/:projectId/transcriptions
POST   /api/projects/:projectId/ai/plans
POST   /api/projects/:projectId/ai/plans/:planId/decisions
GET    /api/mcp/servers/:serverId/tools
POST   /api/mcp/tool-calls
POST   /api/mcp/tool-calls/:callId/decision
POST   /api/projects/:projectId/renders
DELETE /api/projects/:projectId/renders/:renderId
GET    /api/projects/:projectId/events
```

Mutating requests require the launch session token, an allowed loopback origin, a project revision where applicable, and an idempotency key. The events endpoint uses WebSocket transport for project revisions, preview invalidations, AI state, Tool Call state, autosave state, and Render Job progress.

## Data Models

### Project Aggregate

```ts
interface ProjectSnapshot {
  schemaVersion: number;
  projectId: string;
  revision: ProjectRevision;
  name: string;
  settings: ProjectSettings;
  assets: Record<string, SourceAsset>;
  transcripts: Record<string, Transcript>;
  variants: Record<string, TimelineVariant>;
  activeVariantId: string;
  history: HistoryCursor;
}

interface SourceAsset {
  id: string;
  kind: "video" | "audio" | "image" | "document";
  sourceUri: string;
  fingerprint: string;
  probe: MediaProbe;
  proxy: ProxyDescriptor | null;
  availability: "available" | "missing" | "unsupported";
}

interface TimelineVariant {
  id: string;
  derivedFromVariantId: string | null;
  aspectRatio: "16:9" | "9:16";
  durationUs: TimeUs;
  tracks: Track[];
  safeZonePreset: "youtube" | "tiktok";
}
```

`SourceAsset` records are immutable after successful ingest except for availability and derived-media status. Edits create or alter Clips, not assets. Variant conversion structurally shares unchanged Clips and creates new layout properties without altering source timing.

### Timeline Entities

```ts
interface Track {
  id: string;
  kind: "video" | "audio" | "caption" | "graphic";
  order: number;
  rippleEnabled: boolean;
  clips: Clip[];
}

interface Clip {
  id: string;
  assetId: string | null;
  timelineStartUs: TimeUs;
  timelineDurationUs: TimeUs;
  sourceStartUs: TimeUs;
  sourceDurationUs: TimeUs;
  transform: VisualTransform | null;
  gain: number | null;
  generatedContent: GeneratedContent | null;
}

interface TimeRange {
  startUs: TimeUs;
  endUs: TimeUs;
}
```

All intervals are half-open: `[startUs, endUs)`. This prevents adjacent intervals from sharing a frame or sample. Track Clip order is canonicalized by start time and stable Clip ID.

### Operational State

Jobs and external operations use explicit state machines. Invalid transitions are rejected and logged without exposing secrets.

```text
MediaJob: queued -> running -> completed | failed | cancelled
RenderJob: queued -> preparing -> rendering -> verifying -> completed | failed | cancelled
ToolCall: proposed -> awaiting_approval -> approved -> running -> succeeded | failed
                              \-> denied
EditPlanItem: pending -> approved -> applied
                      \-> rejected
                      \-> stale
```

## Security and Privacy

- Bind the local service to loopback only and generate a new high-entropy session token for each launch.
- Validate request origins and reject browser requests from unapproved origins.
- Resolve and canonicalize every filesystem path, then enforce project-root and output-root boundaries.
- Spawn media tools without a shell and with a minimal environment.
- Treat AI output, MCP schemas, tool results, media metadata, transcripts, and imported documents as untrusted data.
- Validate all AI-proposed commands against strict schemas and current Project state.
- Store external Credentials in the operating-system secret store; persist only opaque references.
- Apply recursive redaction to request logs, provider metadata, MCP call records, diagnostics, and project export.
- Require a disclosure showing destination and content categories before the first transfer to each AI provider or MCP Server in a Project.
- Enforce Sensitive Tool Call approval in application code rather than relying on model instructions.
- Default MCP server access to disabled per Project. Revocation fails closed.
- Exclude source media and transcripts from telemetry. MVP telemetry, if enabled, contains only opt-in aggregate operational metrics.

## Error Handling

### Domain Errors

Invalid commands return a stable error code, a human-readable explanation, the current Project revision, and no state mutation. Revision conflicts cause the UI to fetch the latest snapshot and ask the Creator to retry or review stale AI items.

### Media Errors

Unsupported or corrupt assets remain visible with diagnostics but do not enter the Timeline automatically. Proxy failure falls back to the Source Asset when the browser can decode it; otherwise the affected asset remains unavailable. Missing assets mark dependent Clips while the rest of the Project loads.

### AI and Transcription Errors

Provider timeouts, invalid structured output, policy rejection, and partial transcription failures create failed operation records. No Edit Plan item is applied automatically. Retry creates a new attempt linked to the original operation. Partial transcript results identify uncovered ranges.

### MCP Errors

Connection, discovery, timeout, schema, cancellation, and remote-tool errors produce redacted failure details. Dependent plan items remain blocked. A failed or revoked call cannot commit a Project command. Reconnection never replays a mutating Tool Call without a new idempotency check and any required approval.

### Render Errors

A failed worker retains diagnostic metadata and any safe temporary logs but removes incomplete output from the normal export destination. The Project and Source Assets remain unchanged. The UI translates known encoder, disk-space, permission, missing-asset, and cancellation errors into actionable messages.

### Persistence Errors

Project mutations use database transactions. If snapshot writing fails after a command commit, the command log remains authoritative and snapshot generation retries. If the newest snapshot is invalid, startup walks backward to the newest valid snapshot and replays later valid commands.

## Correctness Properties

The property tests will use `fast-check` with at least 100 generated cases per property. Pure Timeline properties should run 250 cases in continuous integration because they do not require media processes.

### Property 1: Source Assets Remain Immutable

For every valid Project and every valid sequence of Clip editing commands, applying the sequence shall leave each pre-existing Source Asset's source URI, fingerprint, probe data, and original media bytes unchanged, and every resulting asset-backed Clip shall reference an existing Source Asset.

**Validates: Requirements 1.3, 2.1, 2.2**

### Property 2: Edit History Round Trip

For every valid Project and every non-empty valid sequence of editing commands, each applied command shall add exactly one history entry, undoing the entire sequence shall restore the initial editable Project state, and redoing the entire sequence shall restore the final editable Project state.

**Validates: Requirements 2.4, 2.5**

### Property 3: Transcript Range Mapping and Ripple Removal

For every valid Timeline and every valid Transcript range, proposing removal shall identify the corresponding Timeline interval without mutation, and approving that proposal shall remove exactly the mapped interval from ripple-enabled Tracks while shifting every later Clip earlier by the removed duration.

**Validates: Requirements 3.2, 3.3**

### Property 4: Caption Timing Is Contained by Transcript Timing

For every valid ordered set of Transcript segments, Caption generation shall produce ordered, non-negative Caption intervals whose text is derived from the covered Transcript words and whose boundaries remain within the covered Transcript interval.

**Validates: Requirements 3.4**

### Property 5: AI Decisions Apply Exactly the Approved Subset

For every valid Edit Plan and every subset of its items selected for approval, applying the decisions shall execute every approved item once, execute no rejected item, preserve state affected only by rejected items, and append one Edit History entry per applied item.

**Validates: Requirements 4.3, 4.4, 4.5, 4.6**

### Property 6: AI Mutations Are Plan-Gated and Explainable

For every Creator request, the AI Editing Agent shall leave Project state unchanged until a valid Edit Plan exists and an item is approved, and every proposed item shall contain a reason and an affected Timeline range when the command is range-based.

**Validates: Requirements 4.1, 4.2**

### Property 7: MCP Invocation Matches Authorization

For every proposed Tool Call, denied calls shall cause zero transport invocations, Sensitive Tool Calls shall cause zero transport invocations before approval, and approved calls shall invoke exactly the approved server, tool name, and inputs once.

**Validates: Requirements 5.3, 5.4, 5.5, 5.6**

### Property 8: MCP Failure Is Atomic

For every Tool Call with dependent Project changes and every generated timeout or failure response, the Tool Call shall finish in a failure state and none of its dependent Project changes shall commit.

**Validates: Requirements 5.7**

### Property 9: Credentials Never Enter Disclosable Records

For every nested Tool Call input, provider record, Edit Plan, history record, and exported Project structure containing generated Credential values at protected input boundaries, the corresponding displayed, logged, persisted, and exported forms shall contain none of those Credential values.

**Validates: Requirements 5.8**

### Property 10: Aspect-Ratio Conversion Preserves Timing and Origin

For every valid Project variant, conversion between 16:9 and 9:16 shall create a distinct editable variant, preserve the original variant unchanged, and preserve Timeline duration and source-time intervals for every unchanged Clip.

**Validates: Requirements 6.1, 6.3**

### Property 11: External Transfer Requires Current Authorization

For every generated sequence of Creator actions, AI requests, MCP consent changes, and Tool Calls, content transfer shall occur only after a Creator-initiated operation and required first-transfer disclosure, and no Tool Call shall begin after its MCP Server consent is revoked.

**Validates: Requirements 10.1, 10.3**

### Property 12: Operation Status Mapping Is Total

For every valid pending, active, completed, denied, cancelled, stale, or failed state of an AI operation or Tool Call, the UI status mapper shall return a non-empty visible label and an accessibility state description.

**Validates: Requirements 10.6**

## Testing Strategy

### Property Tests

Each design property maps to one `fast-check` test so failures report a minimal command sequence or state transition.

| Property | Generator and Oracle | Minimum Cases |
|---|---|---:|
| 1. Source Assets Remain Immutable | Project/asset generator plus asset fingerprint and deep-identity invariant | 250 |
| 2. Edit History Round Trip | Valid command-sequence generator plus normalized snapshot equivalence | 250 |
| 3. Transcript Range Mapping and Ripple Removal | Interval/timeline generator plus reference interval model | 250 |
| 4. Caption Timing Containment | Transcript-word generator plus ordering and containment predicates | 250 |
| 5. Exact Approved Subset | Plan and approval-subset generator plus reference command reducer | 250 |
| 6. Plan-Gated AI Mutation | Request/result/state-machine generator plus pre/post snapshot comparison | 100 |
| 7. MCP Authorization Match | Tool risk/decision generator plus recording fake transport | 250 |
| 8. MCP Failure Atomicity | Failure/timeout generator plus transactional fake project store | 250 |
| 9. Credential Non-Disclosure | Nested secret-bearing data generator plus recursive leak detector | 250 |
| 10. Variant Timing Preservation | Project/variant generator plus normalized timing comparison | 250 |
| 11. Current External Authorization | Consent/action sequence generator plus recording AI/MCP transports | 250 |
| 12. Total Status Mapping | Operation-state generator plus visible-label assertions | 100 |

### Unit Tests

- Command schema validation, interval arithmetic, track ordering, ripple edits, history cursor behavior, idempotency, and revision conflicts.
- Render-graph compilation, path validation, argument construction, preset mapping, and output verification rules.
- AI plan schema and semantic validation, stale-plan detection, risk classification, state transitions, and recursive redaction.
- Snapshot checksums, schema migration, outbox behavior, and fallback selection.

### Integration Tests

- Import representative supported and unsupported media; verify probe, proxy, thumbnail, and waveform jobs.
- Run transcription against deterministic fixture audio; verify failed-range reporting.
- Compare Preview output with render output using selected golden frames and audio timing tolerances.
- Exercise local stdio and remote HTTPS fake MCP Servers for discovery, consent, approval, timeout, revocation, and redaction.
- Render, inspect, cancel, and fail jobs in isolated worker processes.
- Verify autosave with a fake clock, explicit save, crash markers, corrupt-snapshot fallback, and command replay.
- Test WebSocket reconnection and outbox delivery without duplicate Project mutations.
- Run automated accessibility checks and semantic-control assertions for the core UI.

### Example and UI Tests

- Build a short educational edit by importing media, arranging Tracks, editing a Transcript, styling Captions, and undoing changes.
- Review an Education Edit plan and approve only selected silence removals and title cards.
- Apply horizontal and vertical Layout Templates and inspect YouTube and TikTok Safe Zones.
- Lower Preview quality while confirming Render Job settings remain unchanged.
- Navigate core Timeline, Preview, Transcript, Caption, approval, save, and export workflows using only the keyboard.

### Edge-Case Tests

- Corrupt media, missing files, zero-duration and boundary-aligned ranges, overlapping captions, and unavailable codecs.
- Invalid AI output, stale plan revisions, partial transcription, provider timeout, and unsupported requests.
- MCP schema mismatch, denied calls, revoked consent during execution, timeout, malformed output, and attempted Credential reflection.
- Disk-full, invalid output path, worker crash, cancellation race, corrupt snapshot, and interrupted migration.
- Automatic reframing that loses the designated subject.

### End-to-End Smoke Tests

A small checked-in fixture project will run through import, proxy creation, Timeline editing, AI-plan approval with a fake provider, captions, variant creation, save/reopen, and both exports. Media probing shall verify that the YouTube output is horizontal 16:9 and that the TikTok output is vertical 9:16, with expected duration, audio, and video streams.

## Requirement Traceability

| Requirement | Primary Design Coverage |
|---|---|
| 1. Project and Media Management | Media Worker, Project Aggregate, Persistence and Recovery |
| 2. Non-Destructive Timeline Editing | Command-Based Editing, Timeline Core, Timeline Entities |
| 3. Transcript-Based Editing and Captions | Transcript and Caption Service, Timeline Core |
| 4. Education-Focused AI Editing | Constrained AI Editing, AI Orchestrator |
| 5. MCP Tool Integration | MCP as a Trust Boundary, MCP Host, Security and Privacy |
| 6. Horizontal and Vertical Layouts | Project Aggregate, Timeline Entities, Render Graph |
| 7. Preview and Playback | Two Media Paths, Preview Engine |
| 8. Export and Render Jobs | Render Graph and Worker, Render Errors |
| 9. Project Persistence and Recovery | Persistence and Recovery, Persistence Errors |
| 10. Creator Control, Privacy, and Accessibility | Security and Privacy, Editor UI, Application API |
