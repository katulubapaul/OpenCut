import type {
  CommandEnvelopeV1,
  EditCommandV1,
  ProjectSnapshotV1,
  TrackV1,
} from "@opencut/contracts";
import { describe, expect, it } from "vitest";

import {
  applyCommand,
  assertCommandPreconditions,
  canonicalizeTracks,
  checkCommandPreconditions,
  createPreviewInvalidations,
  DOMAIN_ERROR_CODES,
  TimelineDomainError,
} from "./index.js";

const assetClip = {
  id: "clip-video",
  assetId: "asset-video",
  timelineStartUs: 100,
  timelineDurationUs: 400,
  sourceStartUs: 0,
  sourceDurationUs: 400,
  transform: null,
  gain: null,
  generatedContent: null,
} as const;

const addCommand = {
  type: "add_clip",
  variantId: "variant-main",
  trackId: "track-video",
  clip: { ...assetClip, id: "clip-added", timelineStartUs: 600 },
} as const satisfies EditCommandV1;

function envelope(overrides: Partial<CommandEnvelopeV1> = {}): CommandEnvelopeV1 {
  return {
    id: "command-add",
    idempotencyKey: "add-opening-clip",
    expectedRevision: 0,
    actor: "creator",
    command: addCommand,
    ...overrides,
  };
}

function projectWithHistory(): ProjectSnapshotV1 {
  const originalEnvelope = envelope();
  return {
    schemaVersion: 1,
    projectId: "project-1",
    revision: 1,
    name: "Lesson",
    settings: { autosaveInactivityMs: 2_000, previewQuality: "full" },
    assets: {
      "asset-video": {
        id: "asset-video",
        kind: "video",
        sourceUri: "file:///lesson.mp4",
        fingerprint: "sha256:lesson",
        probe: { format: "mp4", durationUs: 2_000, sizeBytes: 100, streams: [] },
        proxy: null,
        availability: "available",
      },
    },
    transcripts: {},
    variants: {
      "variant-main": {
        id: "variant-main",
        derivedFromVariantId: null,
        aspectRatio: "16:9",
        durationUs: 2_000,
        tracks: [
          {
            id: "track-video",
            kind: "video",
            order: 0,
            rippleEnabled: true,
            clips: [{ ...assetClip }],
          },
          {
            id: "track-audio",
            kind: "audio",
            order: 1,
            rippleEnabled: true,
            clips: [],
          },
          {
            id: "track-captions",
            kind: "caption",
            order: 2,
            rippleEnabled: false,
            clips: [],
          },
        ],
        safeZonePreset: "youtube",
      },
    },
    activeVariantId: "variant-main",
    history: {
      cursor: 1,
      entries: [
        {
          id: "history-1",
          revision: 1,
          appliedAt: "2026-01-01T00:00:00.000Z",
          envelope: originalEnvelope,
        },
      ],
    },
  };
}

describe("command revision and idempotency preconditions", () => {
  it("accepts a new command only at the current Project revision", () => {
    const project = projectWithHistory();
    const result = checkCommandPreconditions(
      project,
      envelope({ id: "command-next", idempotencyKey: "next", expectedRevision: 1 }),
    );

    expect(result).toEqual({ status: "accepted" });
  });

  it("returns a stable revision conflict with the current revision", () => {
    const project = projectWithHistory();
    const result = checkCommandPreconditions(
      project,
      envelope({ id: "command-next", idempotencyKey: "next", expectedRevision: 0 }),
    );

    expect(result.status).toBe("rejected");
    if (result.status !== "rejected") throw new Error("Expected rejection");
    expect(result.error.toRecord()).toEqual({
      code: DOMAIN_ERROR_CODES.revisionConflict,
      message: "Expected Project revision 0, but the current revision is 1.",
      currentRevision: 1,
      details: { expectedRevision: 0, actualRevision: 1 },
    });
    expect(() =>
      assertCommandPreconditions(
        project,
        envelope({ id: "command-next", idempotencyKey: "next", expectedRevision: 0 }),
      ),
    ).toThrow(TimelineDomainError);
  });

  it("recognizes an exact retry before checking its now-stale revision", () => {
    const project = projectWithHistory();
    const result = checkCommandPreconditions(project, structuredClone(envelope()));

    expect(result.status).toBe("replay");
    expect(assertCommandPreconditions(project, envelope())?.id).toBe("history-1");
  });

  it("rejects reused idempotency keys and command IDs with stable codes", () => {
    const project = projectWithHistory();
    const changedCommand: EditCommandV1 = { ...addCommand, trackId: "track-audio" };
    const keyConflict = checkCommandPreconditions(
      project,
      envelope({ id: "other-command", command: changedCommand }),
    );
    const idConflict = checkCommandPreconditions(
      project,
      envelope({ idempotencyKey: "other-key", expectedRevision: 1 }),
    );

    expect(keyConflict.status === "rejected" && keyConflict.error.code).toBe(
      DOMAIN_ERROR_CODES.idempotencyKeyConflict,
    );
    expect(idConflict.status === "rejected" && idConflict.error.code).toBe(
      DOMAIN_ERROR_CODES.commandIdConflict,
    );
  });
});

describe("command application protocol", () => {
  it("increments revision, records the idempotency key, canonicalizes, and returns invalidations", () => {
    const project = projectWithHistory();
    const nextEnvelope = envelope({
      id: "command-next",
      idempotencyKey: "next",
      expectedRevision: 1,
    });

    const result = applyCommand(project, nextEnvelope, {
      historyEntryId: "history-next",
      appliedAt: "2026-01-02T00:00:00.000Z",
    });

    expect(result.replayed).toBe(false);
    expect(result.snapshot.revision).toBe(2);
    expect(result.snapshot.history.cursor).toBe(2);
    expect(result.historyEntry.envelope.idempotencyKey).toBe("next");
    expect(result.invalidations).toHaveLength(1);
    expect(
      result.snapshot.variants["variant-main"]?.tracks[0]?.clips.map((clip) => clip.id),
    ).toEqual(["clip-video", "clip-added"]);

    const replay = applyCommand(result.snapshot, nextEnvelope);
    expect(replay.replayed).toBe(true);
    expect(replay.snapshot).toBe(result.snapshot);
    expect(replay.invalidations).toEqual([]);
  });

  it("maps reducer validation failures to a stable domain error", () => {
    const project = projectWithHistory();
    const invalidEnvelope = envelope({
      id: "command-invalid",
      idempotencyKey: "invalid",
      expectedRevision: 1,
      command: { ...addCommand, trackId: "missing-track" },
    });

    expect(() => applyCommand(project, invalidEnvelope)).toThrowError(
      expect.objectContaining({
        code: DOMAIN_ERROR_CODES.invalidEditCommand,
        currentRevision: 1,
      }),
    );
  });
});

describe("canonical Timeline ordering", () => {
  it("sorts Tracks by order and stable ID, and Clips by start and stable ID", () => {
    const clips = [
      { ...assetClip, id: "clip-z", timelineStartUs: 300 },
      { ...assetClip, id: "clip-b", timelineStartUs: 100 },
      { ...assetClip, id: "clip-a", timelineStartUs: 100 },
    ];
    const tracks: TrackV1[] = [
      { id: "track-z", kind: "video", order: 1, rippleEnabled: true, clips },
      { id: "track-b", kind: "audio", order: 0, rippleEnabled: true, clips: [] },
      { id: "track-a", kind: "caption", order: 0, rippleEnabled: false, clips: [] },
    ];

    const canonical = canonicalizeTracks(tracks);

    expect(canonical.map((track) => track.id)).toEqual(["track-a", "track-b", "track-z"]);
    expect(canonical[2]?.clips.map((clip) => clip.id)).toEqual(["clip-a", "clip-b", "clip-z"]);
    expect(tracks.map((track) => track.id)).toEqual(["track-z", "track-b", "track-a"]);
    expect(clips.map((clip) => clip.id)).toEqual(["clip-z", "clip-b", "clip-a"]);
  });
});

describe("Preview invalidations", () => {
  it("invalidates the exact old and new span and both media targets for a move", () => {
    const command: EditCommandV1 = {
      type: "move_clip",
      variantId: "variant-main",
      sourceTrackId: "track-video",
      targetTrackId: "track-audio",
      clipId: "clip-video",
      timelineStartUs: 1_000,
    };

    expect(createPreviewInvalidations(projectWithHistory(), command)).toEqual([
      {
        variantId: "variant-main",
        startUs: 100,
        endUs: 1_400,
        targets: ["composition", "audio"],
        reason: "move_clip",
      },
    ]);
  });

  it("invalidates from a ripple removal through the Timeline end", () => {
    const command: EditCommandV1 = {
      type: "remove_timeline_range",
      variantId: "variant-main",
      range: { startUs: 200, endUs: 300 },
    };

    expect(createPreviewInvalidations(projectWithHistory(), command)).toEqual([
      {
        variantId: "variant-main",
        startUs: 200,
        endUs: 2_000,
        targets: ["composition", "audio", "captions"],
        reason: "remove_timeline_range",
      },
    ]);
  });

  it("uses clip-local invalidation for add/delete and full invalidation for layout", () => {
    const project = projectWithHistory();
    const deleted = createPreviewInvalidations(project, {
      type: "delete_clip",
      variantId: "variant-main",
      trackId: "track-video",
      clipId: "clip-video",
    });
    const added = createPreviewInvalidations(project, addCommand);
    const layout = createPreviewInvalidations(project, {
      type: "set_aspect_ratio",
      variantId: "variant-main",
      aspectRatio: "9:16",
    });

    expect(deleted[0]).toMatchObject({ startUs: 100, endUs: 500, targets: ["composition"] });
    expect(added[0]).toMatchObject({ startUs: 600, endUs: 1_000, targets: ["composition"] });
    expect(layout[0]).toEqual({
      variantId: "variant-main",
      startUs: 0,
      endUs: 2_000,
      targets: ["composition", "captions", "layout"],
      reason: "set_aspect_ratio",
    });
  });
});
