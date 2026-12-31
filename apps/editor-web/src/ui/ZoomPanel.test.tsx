// @vitest-environment jsdom
import type { ClipV1, ProjectSnapshotV1 } from "@opencut/contracts";
import { MEDIA_FIXTURES, ProjectBuilder } from "@opencut/test-fixtures";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import { createCoreCommandRegistry } from "../commands/core-commands.js";
import { activeVariant, createEditorStore } from "../store/editor-store.js";
import { FakeServiceClient, sequentialIds } from "../test-support/fake-service.js";
import { fakePreviewEnvironment } from "../test-support/fake-preview.js";
import { showTool } from "../test-support/inspector.js";
import { installPointerEvents } from "../test-support/pointer-events.js";
import { App } from "./App.js";

installPointerEvents();

afterEach(() => {
  cleanup();
});

/** A 10 s screen recording on the bottom video track, a webcam above it, and captions. */
function lesson(): ProjectSnapshotV1 {
  const builder = new ProjectBuilder("zoom-panel").named("Tutorial");
  const probe = MEDIA_FIXTURES.youtubeImage.expectedProbe;
  for (const id of ["screen", "camera"]) {
    builder.withAsset(MEDIA_FIXTURES.youtubeImage, {
      id,
      kind: "video",
      sourceUri: `file:///media/${id}.webm`,
      probe: {
        ...probe,
        durationUs: 10_000_000,
        streams: [{ ...probe.streams[0]!, kind: "video", durationUs: 10_000_000 }],
      },
    });
  }
  builder.withTrack("video", { id: "v1", order: 0 });
  builder.withTrack("audio", { id: "a1", order: 1 });
  builder.withTrack("caption", { id: "c1", order: 2 });
  builder.withTrack("video", { id: "webcam", order: 4 });
  for (const [track, asset, id] of [
    ["v1", "screen", "rec"],
    ["webcam", "camera", "cam"],
  ] as const) {
    builder.withClip(track, asset, {
      id,
      timelineStartUs: 0,
      timelineDurationUs: 10_000_000,
      sourceStartUs: 0,
      sourceDurationUs: 10_000_000,
    } as Partial<ClipV1>);
  }
  return builder.build() as ProjectSnapshotV1;
}

async function open() {
  const snapshot = lesson();
  const client = new FakeServiceClient(snapshot);
  client.applyEdits = true;
  const store = createEditorStore({ client, createId: sequentialIds("z") });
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
  showTool("Zoom");
  return { client, store };
}

const panel = () => screen.getByRole("region", { name: "Zoom" });

function zoomClip(store: ReturnType<typeof createEditorStore>) {
  const variant = activeVariant(store.getState().project.snapshot)!;
  for (const track of variant.tracks) {
    for (const clip of track.clips) {
      if (clip.generatedContent?.type === "zoom")
        return { track, clip, content: clip.generatedContent };
    }
  }
  return undefined;
}

describe("zoom regions", () => {
  it("adds a zoom just above the screen recording, below the webcam and captions", async () => {
    const { store } = await open();
    act(() => store.setPlayhead(2_000_000));
    fireEvent.click(within(panel()).getByRole("button", { name: "Add zoom at playhead" }));
    await waitFor(() => expect(zoomClip(store)).toBeDefined());
    const added = zoomClip(store)!;
    expect(added.track).toMatchObject({ kind: "graphic", order: 1 });
    expect(added.clip).toMatchObject({ timelineStartUs: 2_000_000, timelineDurationUs: 4_000_000 });
    expect(added.content).toEqual({
      type: "zoom",
      center: { x: 0.5, y: 0.5 },
      scale: 2,
      rampUs: 500_000,
    });
    expect(store.getState().selection.clips).toEqual([
      { trackId: added.track.id, clipId: added.clip.id },
    ]);

    // A second zoom later reuses the zoom track.
    act(() => store.setPlayhead(7_000_000));
    fireEvent.click(within(panel()).getByRole("button", { name: "Add zoom at playhead" }));
    await waitFor(() =>
      expect(
        activeVariant(store.getState().project.snapshot)!.tracks.find(
          (track) => track.id === added.track.id,
        )?.clips,
      ).toHaveLength(2),
    );
  });

  it("changes how far, how fast, and where, one edit each", async () => {
    const { client, store } = await open();
    fireEvent.click(within(panel()).getByRole("button", { name: "Add zoom at playhead" }));
    await within(panel()).findByRole("group", { name: "Zoom presets" });
    fireEvent.click(within(panel()).getByRole("button", { name: "300%" }));
    await waitFor(() => expect(zoomClip(store)?.content.scale).toBe(3));
    const ease = within(panel()).getByLabelText("Ease in and out (seconds)");
    fireEvent.change(ease, { target: { value: "1.2" } });
    fireEvent.blur(ease);
    await waitFor(() => expect(zoomClip(store)?.content.rampUs).toBe(1_200_000));
    const across = within(panel()).getByLabelText("Across (%)");
    fireEvent.change(across, { target: { value: "20" } });
    fireEvent.blur(across);
    await waitFor(() => expect(zoomClip(store)?.content.center).toEqual({ x: 0.2, y: 0.5 }));
    const updates = client
      .callsTo("applyCommand")
      .map((call) => (call.args[1] as { command: { type: string } }).command.type)
      .filter((type) => type === "update_zoom");
    expect(updates).toHaveLength(3);
  });

  it("outlines the zoomed part on the paused Preview, and moves it by dragging", async () => {
    const { store } = await open();
    act(() => store.setPlayhead(1_000_000));
    fireEvent.click(within(panel()).getByRole("button", { name: "Add zoom at playhead" }));
    const outline = await screen.findByTestId("zoom-outline");
    // 2x towards the centre: the middle half of the picture.
    expect([outline.style.left, outline.style.top, outline.style.width]).toEqual([
      "25%",
      "25%",
      "50%",
    ]);
    // The Preview is 800x450 on screen; dragging 200 px right moves the centre by a quarter.
    Object.defineProperty(outline.parentElement!, "getBoundingClientRect", {
      value: () => ({ left: 0, top: 0, width: 800, height: 450, right: 800, bottom: 450 }),
    });
    fireEvent.pointerDown(outline, { clientX: 400, clientY: 225, pointerId: 1 });
    fireEvent.pointerMove(outline, { clientX: 600, clientY: 225, pointerId: 1 });
    expect(outline.style.left).toBe("50%");
    fireEvent.pointerUp(outline, { clientX: 600, clientY: 225, pointerId: 1 });
    await waitFor(() => expect(zoomClip(store)?.content.center).toEqual({ x: 0.75, y: 0.5 }));
    // Dragging past the edge keeps the zoomed part inside the picture.
    fireEvent.pointerDown(outline, { clientX: 400, clientY: 225, pointerId: 1 });
    fireEvent.pointerMove(outline, { clientX: 790, clientY: 225, pointerId: 1 });
    fireEvent.pointerUp(outline, { clientX: 790, clientY: 225, pointerId: 1 });
    await waitFor(() => expect(zoomClip(store)?.content.center).toEqual({ x: 0.75, y: 0.5 }));

    // Outside the zoom, or while playing, there is no outline.
    act(() => store.setPlayhead(8_000_000));
    expect(screen.queryByTestId("zoom-outline")).toBeNull();
  });
});
