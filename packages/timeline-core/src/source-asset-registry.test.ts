import type { ProjectSnapshotV1, SourceAssetV1 } from "@opencut/contracts";
import { describe, expect, it } from "vitest";

import { DOMAIN_ERROR_CODES, TimelineDomainError } from "./domain-errors.js";
import {
  appendHistoryEntry,
  createHistoryEntry,
  initializeEditHistory,
  redo,
  undo,
} from "./history.js";
import {
  findRegisteredSourceAsset,
  registerSourceAssets,
  updateSourceAssetProxy,
} from "./source-asset-registry.js";

function createSnapshot(): ProjectSnapshotV1 {
  return {
    schemaVersion: 1,
    projectId: "project-assets",
    revision: 0,
    name: "Assets",
    settings: { autosaveInactivityMs: 2_000, previewQuality: "full" },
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
}

function createAsset(id: string, sourceUri = `file:///media/${id}.wav`): SourceAssetV1 {
  return {
    id,
    kind: "audio",
    sourceUri,
    fingerprint: `sha256:${id}`,
    probe: {
      format: "wav",
      durationUs: 250_000,
      sizeBytes: 4_044,
      streams: [
        {
          index: 0,
          kind: "audio",
          codec: "pcm_s16le",
          durationUs: 250_000,
          width: null,
          height: null,
          frameRate: null,
          sampleRate: 8_000,
          channels: 1,
        },
      ],
    },
    proxy: null,
    availability: "available",
  };
}

function codeOf(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    if (error instanceof TimelineDomainError) return error.code;
    throw error;
  }
  throw new Error("Expected a domain error.");
}

describe("Source Asset registry", () => {
  it("adds assets in a new revision without touching the Timeline or Edit History", () => {
    const initial = createSnapshot();
    const asset = createAsset("asset-a");

    const next = registerSourceAssets(initial, [asset]);

    expect(next.revision).toBe(1);
    expect(next.assets).toEqual({ "asset-a": asset });
    expect(next.variants).toEqual(initial.variants);
    expect(next.history).toEqual(initial.history);
    expect(initial.assets).toEqual({});
    expect(findRegisteredSourceAsset(next, asset.sourceUri, asset.fingerprint)).toEqual(asset);
    expect(findRegisteredSourceAsset(next, asset.sourceUri, "sha256:other")).toBeUndefined();
  });

  it("never replaces a registered asset and rejects empty or invalid registrations", () => {
    const registered = registerSourceAssets(createSnapshot(), [createAsset("asset-a")]);

    expect(
      codeOf(() => registerSourceAssets(registered, [createAsset("asset-a", "file:///x.wav")])),
    ).toBe(DOMAIN_ERROR_CODES.duplicateEntityId);
    expect(
      codeOf(() => registerSourceAssets(createSnapshot(), [createAsset("b"), createAsset("b")])),
    ).toBe(DOMAIN_ERROR_CODES.duplicateEntityId);
    expect(codeOf(() => registerSourceAssets(createSnapshot(), []))).toBe(
      DOMAIN_ERROR_CODES.invalidEditCommand,
    );
    expect(
      codeOf(() =>
        registerSourceAssets(createSnapshot(), [{ ...createAsset("c"), fingerprint: "" }]),
      ),
    ).toBe(DOMAIN_ERROR_CODES.invalidEditCommand);
  });

  it("keeps assets registered after an edit when the edit is undone and redone", () => {
    const base = createSnapshot();
    const envelope = {
      id: "command-rename",
      idempotencyKey: "key-rename",
      expectedRevision: 0,
      actor: "creator" as const,
      command: {
        type: "set_aspect_ratio" as const,
        variantId: "main",
        aspectRatio: "9:16" as const,
      },
    };
    const edited = structuredClone({ ...base, revision: 1 });
    Object.assign(edited.variants.main ?? {}, { aspectRatio: "9:16", safeZonePreset: "tiktok" });
    let history = appendHistoryEntry(
      initializeEditHistory(base),
      edited,
      createHistoryEntry(envelope, 1, { id: "h1", appliedAt: "2025-01-01T00:00:00.000Z" }),
    );

    // Import after the edit: the checkpoints predate the asset.
    history = { ...history, snapshot: registerSourceAssets(history.snapshot, [createAsset("a")]) };

    const undone = undo(history);
    expect(undone.snapshot.variants.main?.aspectRatio).toBe("16:9");
    expect(Object.keys(undone.snapshot.assets)).toEqual(["a"]);

    const redone = redo(undone);
    expect(redone.snapshot.variants.main?.aspectRatio).toBe("9:16");
    expect(Object.keys(redone.snapshot.assets)).toEqual(["a"]);
  });
});

describe("updateSourceAssetProxy", () => {
  const proxy = {
    uri: "file:///project/proxies/a.mp4",
    width: 1280,
    height: 720,
    codec: "h264",
    status: "ready" as const,
  };

  it("changes only the proxy descriptor, in a new revision that undo keeps", () => {
    const base = createSnapshot();
    const registered = registerSourceAssets(base, [createAsset("a")]);

    const next = updateSourceAssetProxy(registered, "a", proxy);

    expect(next.revision).toBe(registered.revision + 1);
    expect(next.assets.a).toEqual({ ...createAsset("a"), proxy });
    expect(registered.assets.a?.proxy).toBeNull();
    expect(next.variants).toEqual(registered.variants);
    expect(next.history).toEqual(registered.history);
    expect(updateSourceAssetProxy(next, "a", null).assets.a).toEqual(createAsset("a"));
  });

  it("keeps the current descriptor when an earlier edit is undone", () => {
    const registered = registerSourceAssets(createSnapshot(), [createAsset("a")]);
    const envelope = {
      id: "command-aspect",
      idempotencyKey: "key-aspect",
      expectedRevision: registered.revision,
      actor: "creator" as const,
      command: {
        type: "set_aspect_ratio" as const,
        variantId: "main",
        aspectRatio: "9:16" as const,
      },
    };
    const edited = structuredClone({ ...registered, revision: registered.revision + 1 });
    Object.assign(edited.variants.main ?? {}, { aspectRatio: "9:16", safeZonePreset: "tiktok" });
    let history = appendHistoryEntry(
      initializeEditHistory(registered),
      edited,
      createHistoryEntry(envelope, edited.revision, {
        id: "h1",
        appliedAt: "2025-01-01T00:00:00.000Z",
      }),
    );
    history = { ...history, snapshot: updateSourceAssetProxy(history.snapshot, "a", proxy) };

    const undone = undo(history);

    expect(undone.snapshot.variants.main?.aspectRatio).toBe("16:9");
    expect(undone.snapshot.assets.a?.proxy).toEqual(proxy);
  });

  it("rejects unknown assets and invalid descriptors", () => {
    const registered = registerSourceAssets(createSnapshot(), [createAsset("a")]);

    expect(codeOf(() => updateSourceAssetProxy(registered, "missing", proxy))).toBe(
      DOMAIN_ERROR_CODES.assetNotFound,
    );
    expect(codeOf(() => updateSourceAssetProxy(registered, "a", { ...proxy, width: 0 }))).toBe(
      DOMAIN_ERROR_CODES.invalidEditCommand,
    );
  });
});
