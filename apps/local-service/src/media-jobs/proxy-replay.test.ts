import type { ProjectCommandRecord } from "@opencut/project-store/repository";
import { initializeEditHistory, registerSourceAssets } from "@opencut/timeline-core";
import { describe, expect, it } from "vitest";

import { replayCommands } from "../recovery/command-replay.js";
import type { ProjectSnapshotV1, SourceAssetV1 } from "@opencut/contracts";

const asset: SourceAssetV1 = {
  id: "asset-1",
  kind: "video",
  sourceUri: "file:///media/lesson.mp4",
  fingerprint: "sha256:abc",
  probe: {
    format: "mov,mp4,m4a,3gp,3g2,mj2",
    durationUs: 1_000_000,
    sizeBytes: 10,
    streams: [
      {
        index: 0,
        kind: "video",
        codec: "h264",
        durationUs: 1_000_000,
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
};

const base: ProjectSnapshotV1 = {
  schemaVersion: 1,
  projectId: "project-1",
  revision: 0,
  name: "Lesson",
  settings: { autosaveInactivityMs: 60_000, previewQuality: "full" },
  assets: {},
  transcripts: {},
  variants: {
    main: {
      id: "main",
      derivedFromVariantId: null,
      aspectRatio: "16:9",
      durationUs: 0,
      tracks: [],
      safeZonePreset: "youtube",
    },
  },
  activeVariantId: "main",
  history: { cursor: 0, entries: [] },
};

function logEntry(
  revision: number,
  operation: ProjectCommandRecord["operation"],
  envelope: unknown,
): ProjectCommandRecord {
  return {
    projectId: "project-1",
    revision,
    operation,
    operationId: `op-${String(revision)}`,
    envelopeJson: JSON.stringify(envelope),
    historyCursor: 0,
    createdAt: "2024-01-01T00:00:00.000Z",
  };
}

describe("replaying update_asset_proxy", () => {
  it("restores the recorded proxy descriptor outside the Edit History", () => {
    const proxy = {
      uri: "file:///p.mp4",
      width: 1280,
      height: 720,
      codec: "h264",
      status: "ready",
    };
    const log = [
      logEntry(1, "import_assets", { assets: [asset] }),
      logEntry(2, "update_asset_proxy", { assetId: "asset-1", proxy }),
    ];

    const result = replayCommands(initializeEditHistory(base), log);

    expect(result.stoppedAt).toBeNull();
    expect(result.state.snapshot.revision).toBe(2);
    expect(result.state.snapshot.assets["asset-1"]).toEqual({ ...asset, proxy });
    expect(result.state.checkpoints).toHaveLength(1);
    expect(registerSourceAssets(base, [asset]).assets["asset-1"]?.proxy).toBeNull();
  });

  it("stops at a damaged or inapplicable entry", () => {
    const imported = logEntry(1, "import_assets", { assets: [asset] });

    expect(
      replayCommands(initializeEditHistory(base), [
        imported,
        logEntry(2, "update_asset_proxy", { assetId: "asset-1", proxy: { uri: "" } }),
      ]).stoppedAt,
    ).toEqual({ revision: 2, reason: "INVALID_ENVELOPE" });
    expect(
      replayCommands(initializeEditHistory(base), [
        imported,
        logEntry(2, "update_asset_proxy", { assetId: "missing", proxy: null }),
      ]).stoppedAt,
    ).toEqual({ revision: 2, reason: "COMMAND_REJECTED" });
  });
});
