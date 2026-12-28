import { describe, expect, it } from "vitest";

import {
  ApplyCommandRequestV1Schema,
  CONTRACT_SCHEMA_VERSION,
  ClipV1Schema,
  CreateEditPlanRequestV1Schema,
  EditPlanV1Schema,
  JobV1Schema,
  ProjectSnapshotV1Schema,
  SourceAssetV1Schema,
  ToolCallRecordV1Schema,
  TranscriptV1Schema,
  WebSocketEventV1Schema,
} from "./index.js";

const sourceAsset = {
  id: "asset-1",
  kind: "video",
  sourceUri: "file:///project/media/lesson.mp4",
  fingerprint: "sha256:abc",
  probe: {
    format: "mp4",
    durationUs: 5_000_000,
    sizeBytes: 1024,
    streams: [
      {
        index: 0,
        kind: "video",
        codec: "h264",
        durationUs: 5_000_000,
        width: 1920,
        height: 1080,
        frameRate: 30,
        sampleRate: null,
        channels: null,
      },
    ],
  },
  proxy: null,
  availability: "available",
} as const;

const clip = {
  id: "clip-1",
  assetId: "asset-1",
  timelineStartUs: 0,
  timelineDurationUs: 5_000_000,
  sourceStartUs: 0,
  sourceDurationUs: 5_000_000,
  transform: null,
  gain: null,
  generatedContent: null,
} as const;

const addClipEnvelope = {
  id: "command-1",
  idempotencyKey: "add-intro",
  expectedRevision: 0,
  actor: "creator",
  command: {
    type: "add_clip",
    variantId: "variant-1",
    trackId: "track-1",
    clip,
  },
} as const;

const project = {
  schemaVersion: CONTRACT_SCHEMA_VERSION,
  projectId: "project-1",
  revision: 0,
  name: "Lesson",
  settings: { autosaveInactivityMs: 2_000, previewQuality: "full" },
  assets: { "asset-1": sourceAsset },
  transcripts: {},
  variants: {
    "variant-1": {
      id: "variant-1",
      derivedFromVariantId: null,
      aspectRatio: "16:9",
      durationUs: 0,
      tracks: [
        {
          id: "track-1",
          kind: "video",
          order: 0,
          rippleEnabled: true,
          clips: [],
        },
      ],
      safeZonePreset: "youtube",
    },
  },
  activeVariantId: "variant-1",
  history: { cursor: 0, entries: [] },
} as const;

describe("versioned project and timeline schemas", () => {
  it("accepts a version 1 project with an empty initialized timeline", () => {
    expect(ProjectSnapshotV1Schema.parse(project)).toEqual(project);
    expect(SourceAssetV1Schema.parse(sourceAsset)).toEqual(sourceAsset);
    expect(ClipV1Schema.parse(clip)).toEqual(clip);
  });

  it("rejects unsupported schema versions, unknown fields, and invalid durations", () => {
    expect(ProjectSnapshotV1Schema.safeParse({ ...project, schemaVersion: 2 }).success).toBe(false);
    expect(SourceAssetV1Schema.safeParse({ ...sourceAsset, credential: "secret" }).success).toBe(
      false,
    );
    expect(ClipV1Schema.safeParse({ ...clip, timelineDurationUs: 0 }).success).toBe(false);
  });
});

describe("transcript, plan, MCP, and job schemas", () => {
  it("accepts time-aligned transcript output and rejects reversed word timing", () => {
    const transcript = {
      schemaVersion: CONTRACT_SCHEMA_VERSION,
      id: "transcript-1",
      assetId: "asset-1",
      language: "en",
      status: "completed",
      segments: [
        {
          id: "segment-1",
          text: "Welcome",
          startUs: 0,
          endUs: 400_000,
          words: [
            {
              id: "word-1",
              text: "Welcome",
              startUs: 0,
              endUs: 400_000,
              confidence: 0.99,
            },
          ],
        },
      ],
      failedRanges: [],
    };

    expect(TranscriptV1Schema.safeParse(transcript).success).toBe(true);
    transcript.segments[0]!.words[0]!.endUs = 0;
    expect(TranscriptV1Schema.safeParse(transcript).success).toBe(false);
  });

  it("validates explainable edit plans and proposed MCP call details", () => {
    const plan = {
      schemaVersion: CONTRACT_SCHEMA_VERSION,
      id: "plan-1",
      projectId: "project-1",
      request: "Add the opening clip",
      status: "ready",
      baseRevision: 0,
      omittedItems: [],
      error: null,
      disclosureRecordId: "disclosure-1",
      createdAt: "2025-01-01T00:00:00.000Z",
      updatedAt: "2025-01-01T00:00:00.000Z",
      items: [
        {
          id: "item-1",
          summary: "Add intro",
          reason: "The requested intro starts the lesson",
          affectedRange: null,
          command: addClipEnvelope.command,
          preconditionRevision: 0,
          decision: "pending",
        },
      ],
      providerMetadata: {
        provider: "test-provider",
        model: null,
        requestId: null,
        details: {},
      },
    };
    const call = {
      schemaVersion: CONTRACT_SCHEMA_VERSION,
      id: "call-1",
      projectId: "project-1",
      serverId: "server-1",
      serverName: "Research",
      destination: "research.example.com",
      toolName: "search",
      purpose: "Find supporting material",
      redactedInputs: { query: "topic" },
      risk: "read_only",
      riskReason: "The server marks this tool as read-only.",
      status: "proposed",
      planId: "plan-1",
      dependentPlanItemIds: ["item-1"],
      result: null,
      failureCode: null,
      failureMessage: null,
      createdAt: "2025-01-01T00:00:00.000Z",
      updatedAt: "2025-01-01T00:00:00.000Z",
    };

    expect(EditPlanV1Schema.safeParse(plan).success).toBe(true);
    expect(ToolCallRecordV1Schema.safeParse(call).success).toBe(true);
    expect(
      EditPlanV1Schema.safeParse({ ...plan, items: [{ ...plan.items[0], reason: "" }] }).success,
    ).toBe(false);
  });

  it("validates media and render job state shapes", () => {
    const renderJob = {
      schemaVersion: CONTRACT_SCHEMA_VERSION,
      kind: "render",
      id: "render-1",
      projectId: "project-1",
      projectRevision: 4,
      variantId: "variant-1",
      preset: "youtube",
      status: "rendering",
      progress: {
        percent: 25,
        phase: "encoding",
        processedDurationUs: 1_000_000,
        estimatedCompletionAt: null,
      },
      fileName: "lesson-youtube.mp4",
      durationUs: 4_000_000,
      outputUri: null,
      outputSizeBytes: null,
      errorCode: null,
      errorMessage: null,
      createdAt: "2025-01-01T00:00:00.000Z",
      updatedAt: "2025-01-01T00:00:00.000Z",
    };

    expect(JobV1Schema.safeParse(renderJob).success).toBe(true);
    expect(
      JobV1Schema.safeParse({
        ...renderJob,
        status: "running",
        progress: { ...renderJob.progress, percent: 101 },
      }).success,
    ).toBe(false);
  });
});

describe("API request and WebSocket event schemas", () => {
  it("accepts command and AI plan requests with explicit contract versions", () => {
    expect(
      ApplyCommandRequestV1Schema.safeParse({
        schemaVersion: CONTRACT_SCHEMA_VERSION,
        envelope: addClipEnvelope,
      }).success,
    ).toBe(true);
    expect(
      CreateEditPlanRequestV1Schema.safeParse({
        schemaVersion: CONTRACT_SCHEMA_VERSION,
        request: "Tighten the introduction",
        expectedRevision: 0,
        selectedRanges: [{ startUs: 0, endUs: 1_000_000 }],
        disclosureRecordId: "disclosure-1",
        idempotencyKey: "plan-1",
      }).success,
    ).toBe(true);
  });

  it("accepts typed job events and rejects payloads for a different event type", () => {
    const event = {
      schemaVersion: CONTRACT_SCHEMA_VERSION,
      eventId: "event-1",
      projectId: "project-1",
      occurredAt: "2025-01-01T00:00:00.000Z",
      type: "project.revision_changed",
      payload: { revision: 1, commandId: "command-1" },
    };

    expect(WebSocketEventV1Schema.safeParse(event).success).toBe(true);
    expect(
      WebSocketEventV1Schema.safeParse({
        ...event,
        payload: { status: "saved", snapshotId: null, failureCode: null },
      }).success,
    ).toBe(false);
  });
});
