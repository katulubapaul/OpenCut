// @vitest-environment jsdom
import type { EditCommandV1, ProjectSnapshotV1 } from "@opencut/contracts";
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
      "Select a video or audio clip",
    );
    act(() => store.setSelection([{ trackId: "video-1", clipId: "picture" }]));
    expect(screen.getByTestId("clip-selection-hint").textContent).toContain(
      "Pictures and text have no speed",
    );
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
