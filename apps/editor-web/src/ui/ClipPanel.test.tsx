// @vitest-environment jsdom
import type { EditCommandV1, ProjectSnapshotV1, SourceAssetV1 } from "@opencut/contracts";
import { ProjectBuilder } from "@opencut/test-fixtures/builders";
import { MEDIA_FIXTURES } from "@opencut/test-fixtures/media";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createCoreCommandRegistry } from "../commands/core-commands.js";
import { createEditorStore } from "../store/editor-store.js";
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

const S = 1_000_000;

/** Video 1: "shot" (0-4 s of a 20 s lecture), "next" (4-6 s), and a slide (6-7 s). */
function lesson(): ProjectSnapshotV1 {
  const builder = new ProjectBuilder("clip-tab").named("Lesson");
  builder.withAsset(MEDIA_FIXTURES.youtubeImage, {
    id: "lecture",
    kind: "video",
    sourceUri: "file:///media/lecture.mp4",
    probe: { ...MEDIA_FIXTURES.youtubeImage.expectedProbe, durationUs: 20 * S },
  });
  builder.withAsset(MEDIA_FIXTURES.tiktokImage, {
    id: "slide",
    sourceUri: "file:///media/slide.png",
  });
  builder.withTrack("video", { id: "video-1" });
  for (const [id, start, source] of [
    ["shot", 0, 0],
    ["next", 4 * S, 10 * S],
  ] as const) {
    builder.withClip("video-1", "lecture", {
      id,
      timelineStartUs: start,
      timelineDurationUs: id === "shot" ? 4 * S : 2 * S,
      sourceStartUs: source,
      sourceDurationUs: id === "shot" ? 4 * S : 2 * S,
      gain: 1,
    });
  }
  builder.withClip("video-1", "slide", {
    id: "picture",
    timelineStartUs: 6 * S,
    timelineDurationUs: S,
    sourceStartUs: 0,
    sourceDurationUs: S,
  });
  return builder.build();
}

async function open() {
  const snapshot = lesson();
  const client = new FakeServiceClient(snapshot);
  client.applyEdits = true;
  const store = createEditorStore({ client, createId: sequentialIds("new") });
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
  showTool("Clip");
  return { client, store };
}

const panel = () => screen.getByRole("region", { name: "Clip" });

function speedCommands(client: FakeServiceClient) {
  return client
    .callsTo("applyCommand")
    .map((call) => (call.args[1] as { command: EditCommandV1 }).command)
    .filter((command) => command.type === "set_clip_speed");
}

describe("Clip tab speed", () => {
  it("explains what to select, and that pictures have no speed", async () => {
    const { store } = await open();
    expect(screen.getByTestId("clip-selection-hint").textContent).toContain(
      "Select a clip on the timeline",
    );
    act(() => store.setSelection([{ trackId: "video-1", clipId: "picture" }]));
    expect(screen.getByTestId("clip-selection-hint").textContent).toContain(
      "Pictures have no speed",
    );
    // A picture's colours can still be corrected.
    expect(within(panel()).getByRole("slider", { name: "Brightness" })).toBeTruthy();
  });

  it("speeds a clip up with a preset, moving the clips after it", async () => {
    const { client, store } = await open();
    act(() => store.setSelection([{ trackId: "video-1", clipId: "shot" }]));
    const presets = within(panel()).getByRole("group", { name: "Speed presets" });
    expect(within(presets).getByRole("button", { name: "100%" }).getAttribute("aria-pressed")).toBe(
      "true",
    );

    fireEvent.click(within(presets).getByRole("button", { name: "200%" }));
    await waitFor(() => expect(speedCommands(client)).toHaveLength(1));
    expect(speedCommands(client)[0]).toMatchObject({ clipId: "shot", speed: 2, ripple: true });
    await waitFor(() =>
      expect(
        within(presets).getByRole("button", { name: "200%" }).getAttribute("aria-pressed"),
      ).toBe("true"),
    );
    expect(screen.getByTestId("speed-length").textContent).toBe("00:02.000");
    // The next clip moved back to meet it; the timeline says the clip is faster.
    const next = store
      .getState()
      .project.snapshot?.variants[
        store.getState().project.snapshot!.activeVariantId
      ]?.tracks[0]?.clips.find((clip) => clip.id === "next");
    expect(next?.timelineStartUs).toBe(2 * S);
    expect(
      screen
        .getAllByRole("button", { name: /^lecture\.mp4, video clip, 0\.000 seconds/ })[0]
        ?.getAttribute("aria-label"),
    ).toContain("speed 200%");
  });

  it("takes a typed speed, and limits it to 25% to 400%", async () => {
    const { client, store } = await open();
    act(() => store.setSelection([{ trackId: "video-1", clipId: "next" }]));
    const field = within(panel()).getByLabelText("Speed (%)");
    fireEvent.change(field, { target: { value: "50" } });
    fireEvent.blur(field);
    await waitFor(() => expect(speedCommands(client)).toHaveLength(1));
    expect(speedCommands(client)[0]).toMatchObject({ speed: 0.5 });

    fireEvent.change(field, { target: { value: "1000" } });
    fireEvent.blur(field);
    await waitFor(() => expect(speedCommands(client)).toHaveLength(2));
    expect(speedCommands(client)[1]).toMatchObject({ speed: 4 });
  });

  it("without moving later clips, says when the slower clip would cover the next one", async () => {
    const { client, store } = await open();
    act(() => store.setSelection([{ trackId: "video-1", clipId: "shot" }]));
    fireEvent.click(within(panel()).getByLabelText("Move later clips on this track"));
    expect(localStorage.getItem("opencut.speed.ripple")).toBe("false");
    fireEvent.click(within(panel()).getByRole("button", { name: "50%" }));
    expect((await within(panel()).findByRole("alert")).textContent).toContain(
      "would cover the clip after it",
    );
    expect(speedCommands(client)).toHaveLength(1);
    expect(screen.getByTestId("speed-length").textContent).toBe("00:04.000");
  });
});

const FRAME: SourceAssetV1 = {
  id: "asset-frame",
  kind: "image",
  sourceUri: "file:///data/projects/p/frames/Frame%201.5s%20abcd.png",
  fingerprint: "e".repeat(64),
  probe: MEDIA_FIXTURES.youtubeImage.expectedProbe,
  proxy: null,
  availability: "available",
};

describe("Clip tab freeze frame", () => {
  it("holds the frame at the playhead as one edit, then selects the held picture", async () => {
    const { client, store } = await open();
    client.frameAsset = FRAME;
    act(() => store.setSelection([{ trackId: "video-1", clipId: "shot" }]));
    act(() => store.setPlayhead(1_500_000));

    commitField("Hold for (seconds)", "3");
    fireEvent.click(within(panel()).getByRole("button", { name: "Freeze frame at 00:01.500" }));

    await waitFor(() =>
      expect(within(panel()).getByRole("status").textContent).toContain(
        "Froze the frame at 00:01.500 for 00:03.000",
      ),
    );
    // The frame 1.5 s into the clip is 1.5 s into its source (it starts at 0).
    expect(client.callsTo("captureFrame")[0]?.args.slice(1)).toEqual(["lecture", 1_500_000]);
    const commands = client
      .callsTo("applyCommand")
      .map((call) => (call.args[1] as { command: EditCommandV1 }).command);
    expect(commands).toEqual([
      expect.objectContaining({
        type: "insert_freeze_frame",
        trackId: "video-1",
        clipId: "shot",
        atUs: 1_500_000,
        frame: expect.objectContaining({
          assetId: "asset-frame",
          timelineStartUs: 1_500_000,
          timelineDurationUs: 3 * S,
          gain: null,
        }),
      }),
    ]);
    const tracks =
      store.getState().project.snapshot!.variants[
        store.getState().project.snapshot!.activeVariantId
      ]!.tracks;
    const starts = tracks[0]!.clips
      .map((clip) => [clip.assetId, clip.timelineStartUs, clip.timelineDurationUs])
      .sort((a, b) => Number(a[1]) - Number(b[1]));
    expect(starts).toEqual([
      ["lecture", 0, 1_500_000],
      ["asset-frame", 1_500_000, 3 * S],
      ["lecture", 4_500_000, 2_500_000],
      ["lecture", 7 * S, 2 * S],
      ["slide", 9 * S, S],
    ]);
    expect(store.getState().selection.clips[0]?.clipId).toBe(
      (commands[0] as Extract<EditCommandV1, { type: "insert_freeze_frame" }>).frame.id,
    );
  });

  it("asks for the playhead on the clip, and says when the frame could not be saved", async () => {
    const { client, store } = await open();
    act(() => store.setSelection([{ trackId: "video-1", clipId: "next" }]));
    act(() => store.setPlayhead(S));
    expect(within(panel()).getByRole("button", { name: /^Freeze frame at/ })).toHaveProperty(
      "disabled",
      true,
    );
    expect(within(panel()).getByText(/Move the playhead onto this clip/)).toBeTruthy();

    act(() => store.setPlayhead(5 * S));
    client.frameAsset = null;
    fireEvent.click(within(panel()).getByRole("button", { name: "Freeze frame at 00:05.000" }));
    expect((await within(panel()).findByRole("alert")).textContent).toMatch(
      /^The frame was not held\./,
    );
    expect(client.callsTo("applyCommand")).toHaveLength(0);
  });
});

function commitField(label: string, value: string): void {
  const field = within(panel()).getByLabelText(label);
  fireEvent.change(field, { target: { value } });
  fireEvent.blur(field);
}

describe("Clip tab colour", () => {
  it("applies each slider when let go, as one edit, and resets", async () => {
    const { client, store } = await open();
    act(() => store.setSelection([{ trackId: "video-1", clipId: "shot" }]));
    const colorCommands = () =>
      client
        .callsTo("applyCommand")
        .map((call) => (call.args[1] as { command: EditCommandV1 }).command)
        .filter((command) => command.type === "set_clip_color");
    const reset = within(panel()).getByRole("button", { name: "Reset colour" });
    expect(reset).toHaveProperty("disabled", true);

    const brightness = within(panel()).getByRole("slider", { name: "Brightness" });
    fireEvent.change(brightness, { target: { value: "30" } });
    fireEvent.change(brightness, { target: { value: "25" } });
    expect(colorCommands()).toHaveLength(0);
    fireEvent.pointerUp(brightness);
    await waitFor(() => expect(colorCommands()).toHaveLength(1));
    expect(colorCommands()[0]).toMatchObject({
      clipId: "shot",
      color: { brightness: 25, contrast: 0, saturation: 0, temperature: 0 },
    });

    const warmth = within(panel()).getByRole("slider", { name: "Temperature (cool to warm)" });
    // Arrow keys: one edit once the presses pause, not one per step.
    for (const value of ["-10", "-20", "-30", "-40"]) {
      fireEvent.change(warmth, { target: { value } });
      fireEvent.keyUp(warmth, { key: "ArrowLeft" });
    }
    expect(colorCommands()).toHaveLength(1);
    await waitFor(() => expect(colorCommands()).toHaveLength(2), { timeout: 2_000 });
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(colorCommands()).toHaveLength(2);
    expect(colorCommands()[1]).toMatchObject({ color: { brightness: 25, temperature: -40 } });

    await waitFor(() => expect(reset).toHaveProperty("disabled", false));
    fireEvent.click(reset);
    await waitFor(() => expect(colorCommands()).toHaveLength(3));
    expect(colorCommands()[2]).toMatchObject({ color: null });
  });
});
