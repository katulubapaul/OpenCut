// @vitest-environment jsdom
import type { ProjectSnapshotV1, SourceAssetV1 } from "@opencut/contracts";
import { ProjectBuilder } from "@opencut/test-fixtures/builders";
import { MEDIA_FIXTURES } from "@opencut/test-fixtures/media";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createCoreCommandRegistry } from "../commands/core-commands.js";
import { activeVariant, createEditorStore } from "../store/editor-store.js";
import { FakeServiceClient, sequentialIds } from "../test-support/fake-service.js";
import { fakePreviewEnvironment } from "../test-support/fake-preview.js";
import { showTool } from "../test-support/inspector.js";
import { App } from "./App.js";

beforeEach(() => {
  localStorage.clear();
});

afterEach(() => {
  cleanup();
});

const probe = {
  format: "mov,mp4,m4a,3gp,3g2,mj2",
  durationUs: 8_000_000,
  sizeBytes: 1,
  streams: [
    {
      ...MEDIA_FIXTURES.youtubeImage.expectedProbe.streams[0]!,
      kind: "video" as const,
      durationUs: 8_000_000,
    },
    {
      index: 1,
      kind: "audio" as const,
      codec: "aac",
      durationUs: 8_000_000,
      width: null,
      height: null,
      frameRate: null,
      sampleRate: 48_000,
      channels: 2,
    },
  ],
};

const CLEANED: SourceAssetV1 = {
  id: "cleaned",
  kind: "video",
  sourceUri:
    "file:///data/projects/p/cleaned/lecture%20(cleaned%2C%20noise%20medium%2C%20voice)%20ab12.mkv",
  fingerprint: "c".repeat(64),
  probe: { ...probe, format: "matroska,webm" },
  proxy: null,
  availability: "available",
};

/** An 8 s lecture used by two clips, with a transcript. */
function lesson(): ProjectSnapshotV1 {
  const builder = new ProjectBuilder("cleanup").named("Lesson");
  builder.withAsset(MEDIA_FIXTURES.youtubeImage, {
    id: "lecture",
    kind: "video",
    sourceUri: "file:///media/lecture.mp4",
    probe,
  });
  builder.withTrack("video", { id: "video-1" });
  for (const [id, start] of [
    ["a", 0],
    ["b", 4_000_000],
  ] as const) {
    builder.withClip("video-1", "lecture", {
      id,
      timelineStartUs: start,
      timelineDurationUs: 4_000_000,
      sourceStartUs: start,
      sourceDurationUs: 4_000_000,
      gain: 1,
    });
  }
  return builder.build();
}

async function open() {
  const snapshot = lesson();
  const client = new FakeServiceClient(snapshot);
  client.applyEdits = true;
  client.cleanedAsset = CLEANED;
  const store = createEditorStore({ client, createId: sequentialIds("n") });
  render(
    <App
      store={store}
      registry={createCoreCommandRegistry()}
      isApple={false}
      keyboardTarget={window}
      previewEnvironment={fakePreviewEnvironment().environment}
    />,
  );
  await act(() => store.openProject(snapshot.projectId));
  await screen.findByRole("heading", { level: 2, name: snapshot.name });
  showTool("Audio");
  act(() => store.setSelection([{ trackId: "video-1", clipId: "a" }]));
  return { client, store };
}

const section = () =>
  within(screen.getByRole("region", { name: "Audio" })).getByRole("group", {
    name: "Clean up sound",
  });

describe("cleaning up sound", () => {
  it("makes a cleaned copy with the chosen options and plays it in every clip of the file", async () => {
    const { client, store } = await open();
    fireEvent.change(within(section()).getByLabelText("Electrical hum"), {
      target: { value: "50" },
    });
    fireEvent.change(within(section()).getByLabelText("Background noise"), {
      target: { value: "strong" },
    });
    fireEvent.click(within(section()).getByRole("button", { name: "Clean up sound" }));
    await waitFor(() =>
      expect(within(section()).getByTestId("cleanup-announcement").textContent).toBe(
        "The sound is cleaned up in 2 clips. Undo brings back the original.",
      ),
    );
    expect(client.callsTo("cleanAudio")[0]?.args[1]).toEqual({
      assetId: "lecture",
      noiseReduction: "strong",
      hum: "50",
      voiceClarity: true,
    });
    const clips = () =>
      activeVariant(store.getState().project.snapshot)!.tracks[0]!.clips.map(
        (clip) => clip.assetId,
      );
    expect(clips()).toEqual(["cleaned", "cleaned"]);
    expect(
      (client.callsTo("applyCommand").at(-1)?.args[1] as { command: unknown }).command,
    ).toMatchObject({ type: "replace_clip_asset", fromAssetId: "lecture", toAssetId: "cleaned" });
    // The choices are remembered, and the clip now says it plays a cleaned copy.
    expect(JSON.parse(localStorage.getItem("opencut.audioCleanup.options") ?? "{}")).toEqual({
      noiseReduction: "strong",
      hum: "50",
      voiceClarity: true,
    });
    expect(within(section()).getByTestId("cleaned-note")).toBeTruthy();
  });

  it("cannot run with nothing chosen, and explains a failure", async () => {
    const { client } = await open();
    fireEvent.change(within(section()).getByLabelText("Background noise"), {
      target: { value: "off" },
    });
    fireEvent.click(within(section()).getByLabelText("Clearer voice"));
    expect(
      (within(section()).getByRole("button", { name: "Clean up sound" }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
    fireEvent.click(within(section()).getByLabelText("Clearer voice"));
    client.cleanedAsset = null;
    fireEvent.click(within(section()).getByRole("button", { name: "Clean up sound" }));
    expect((await within(section()).findByRole("alert")).textContent).toMatch(
      /^The sound was not cleaned up\./,
    );
  });
});
