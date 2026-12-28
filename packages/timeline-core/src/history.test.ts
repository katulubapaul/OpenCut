import type {
  CommandEnvelopeV1,
  HistoryEntryV1,
  ProjectSnapshotV1,
  TimelineVariantV1,
} from "@opencut/contracts";
import { describe, expect, it } from "vitest";

import {
  appendHistoryEntry,
  canRedo,
  canUndo,
  createHistoryEntry,
  initializeEditHistory,
  normalizeProjectSnapshot,
  projectSnapshotsEqual,
  redo,
  undo,
} from "./history.js";

const APPLIED_AT = "2025-01-02T03:04:05.000Z";

function createVariant(id: string, aspectRatio: "16:9" | "9:16" = "16:9"): TimelineVariantV1 {
  return {
    id,
    derivedFromVariantId: null,
    aspectRatio,
    durationUs: 0,
    tracks: [],
    safeZonePreset: aspectRatio === "16:9" ? "youtube" : "tiktok",
  };
}

function createSnapshot(
  revision = 0,
  name = "Initial project",
  variant = createVariant("variant-main"),
): ProjectSnapshotV1 {
  return {
    schemaVersion: 1,
    projectId: "project-history",
    revision,
    name,
    settings: { autosaveInactivityMs: 2_000, previewQuality: "full" },
    assets: {},
    transcripts: {},
    variants: { [variant.id]: variant },
    activeVariantId: variant.id,
    history: { cursor: 0, entries: [] },
  };
}

function createEnvelope(expectedRevision: number, id: string): CommandEnvelopeV1 {
  return {
    id: `command-${id}`,
    idempotencyKey: `idempotency-${id}`,
    expectedRevision,
    actor: "creator",
    command: {
      type: "set_aspect_ratio",
      variantId: "variant-main",
      aspectRatio: "16:9",
    },
  };
}

function createEntry(
  expectedRevision: number,
  resultingRevision: number,
  id: string,
): HistoryEntryV1 {
  return createHistoryEntry(createEnvelope(expectedRevision, id), resultingRevision, {
    id: `history-${id}`,
    appliedAt: APPLIED_AT,
  });
}

describe("Edit History", () => {
  it("creates immutable entries from applied command envelopes", () => {
    const envelope = createEnvelope(0, "first");
    const entry = createHistoryEntry(envelope, 1, {
      id: "history-first",
      appliedAt: APPLIED_AT,
    });

    if (envelope.command.type !== "set_aspect_ratio") {
      throw new Error("Test envelope must set the Aspect Ratio");
    }
    envelope.command.aspectRatio = "9:16";

    expect(entry).toEqual({
      id: "history-first",
      revision: 1,
      appliedAt: APPLIED_AT,
      envelope: createEnvelope(0, "first"),
    });
  });

  it("appends one entry per edit and moves the cursor to the branch tip", () => {
    const initial = createSnapshot();
    const history = initializeEditHistory(initial);
    const next = createSnapshot(1, "First edit");
    const appended = appendHistoryEntry(history, next, createEntry(0, 1, "first"));

    initial.name = "Mutated outside history";
    next.name = "Also mutated outside history";

    expect(appended.snapshot.name).toBe("First edit");
    expect(appended.snapshot.history.cursor).toBe(1);
    expect(appended.snapshot.history.entries).toHaveLength(1);
    expect(appended.checkpoints).toHaveLength(2);
    expect(history.snapshot.name).toBe("Initial project");
  });

  it("undoes and redoes editable state while revisions remain monotonic", () => {
    let history = initializeEditHistory(createSnapshot());
    history = appendHistoryEntry(
      history,
      createSnapshot(1, "First edit"),
      createEntry(0, 1, "first"),
    );
    history = appendHistoryEntry(
      history,
      createSnapshot(2, "Second edit"),
      createEntry(1, 2, "second"),
    );
    const finalSnapshot = history.snapshot;

    history = undo(history);
    expect(history.snapshot.name).toBe("First edit");
    expect(history.snapshot.revision).toBe(3);
    expect(history.snapshot.history.cursor).toBe(1);
    expect(canUndo(history)).toBe(true);
    expect(canRedo(history)).toBe(true);

    history = undo(history);
    expect(history.snapshot.name).toBe("Initial project");
    expect(history.snapshot.revision).toBe(4);
    expect(history.snapshot.history.cursor).toBe(0);
    expect(projectSnapshotsEqual(history.snapshot, createSnapshot())).toBe(true);

    history = redo(redo(history));
    expect(history.snapshot.name).toBe("Second edit");
    expect(history.snapshot.revision).toBe(6);
    expect(history.snapshot.history.cursor).toBe(2);
    expect(projectSnapshotsEqual(history.snapshot, finalSnapshot)).toBe(true);
  });

  it("truncates the abandoned redo branch when a new edit follows undo", () => {
    let history = initializeEditHistory(createSnapshot());
    history = appendHistoryEntry(
      history,
      createSnapshot(1, "First edit"),
      createEntry(0, 1, "first"),
    );
    history = appendHistoryEntry(
      history,
      createSnapshot(2, "Abandoned edit"),
      createEntry(1, 2, "abandoned"),
    );
    history = undo(history);

    const replacement = createSnapshot(4, "Replacement edit");
    history = appendHistoryEntry(history, replacement, createEntry(3, 4, "replacement"));

    expect(history.snapshot.history.entries.map((entry) => entry.id)).toEqual([
      "history-first",
      "history-replacement",
    ]);
    expect(history.snapshot.history.cursor).toBe(2);
    expect(history.checkpoints).toHaveLength(3);
    expect(canRedo(history)).toBe(false);
    expect(redo(history)).toBe(history);
  });

  it("treats undo and redo at cursor boundaries as no-ops", () => {
    const initial = initializeEditHistory(createSnapshot());
    expect(undo(initial)).toBe(initial);

    const appended = appendHistoryEntry(
      initial,
      createSnapshot(1, "First edit"),
      createEntry(0, 1, "first"),
    );
    expect(redo(appended)).toBe(appended);
  });

  it("normalizes operational metadata and canonical collection ordering", () => {
    const firstVariant = createVariant("variant-a");
    firstVariant.tracks = [
      { id: "track-b", kind: "video", order: 1, rippleEnabled: true, clips: [] },
      { id: "track-a", kind: "video", order: 0, rippleEnabled: true, clips: [] },
    ];
    const left = createSnapshot(1, "Equivalent", firstVariant);
    left.variants["variant-z"] = createVariant("variant-z");

    const right = createSnapshot(99, "Equivalent", createVariant("variant-a"));
    right.variants = {
      "variant-z": createVariant("variant-z"),
      "variant-a": {
        ...firstVariant,
        tracks: [...firstVariant.tracks].reverse(),
      },
    };
    right.history = {
      cursor: 1,
      entries: [createEntry(0, 1, "ignored")],
    };

    expect(normalizeProjectSnapshot(left)).toEqual(normalizeProjectSnapshot(right));
    expect(projectSnapshotsEqual(left, right)).toBe(true);

    right.name = "A real editable change";
    expect(projectSnapshotsEqual(left, right)).toBe(false);
  });

  it("rejects invalid history initialization and mismatched revisions", () => {
    const nonEmpty = createSnapshot();
    nonEmpty.history = { cursor: 0, entries: [createEntry(0, 1, "existing")] };
    expect(() => initializeEditHistory(nonEmpty)).toThrow("empty history");

    const history = initializeEditHistory(createSnapshot());
    expect(() =>
      appendHistoryEntry(history, createSnapshot(2, "Skipped revision"), createEntry(0, 1, "bad")),
    ).toThrow("must match the resulting snapshot revision");
  });
});
