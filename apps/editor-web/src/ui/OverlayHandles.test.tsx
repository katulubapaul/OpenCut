// @vitest-environment jsdom
import type { ClipV1, EditCommandV1, ProjectSnapshotV1 } from "@opencut/contracts";
import { ProjectBuilder } from "@opencut/test-fixtures/builders";
import { MEDIA_FIXTURES } from "@opencut/test-fixtures/media";
import { BASE_TEXT_STYLE } from "@opencut/timeline-core";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import { createCoreCommandRegistry } from "../commands/core-commands.js";
import { createEditorStore } from "../store/editor-store.js";
import { FakeServiceClient, sequentialIds } from "../test-support/fake-service.js";
import { fakePreviewEnvironment } from "../test-support/fake-preview.js";
import { installPointerEvents } from "../test-support/pointer-events.js";
import { App } from "./App.js";

installPointerEvents();

afterEach(() => {
  cleanup();
});

/** A video, a logo picture at the right, and a text "Fractions" in the middle, 0-4 s. */
function lesson(): ProjectSnapshotV1 {
  const builder = new ProjectBuilder("handles").named("Lesson");
  builder.withAsset(MEDIA_FIXTURES.youtubeImage, {
    id: "lecture",
    kind: "video",
    sourceUri: "file:///media/lecture.mp4",
    probe: { ...MEDIA_FIXTURES.youtubeImage.expectedProbe, durationUs: 4_000_000 },
  });
  builder.withAsset(MEDIA_FIXTURES.youtubeImage, {
    id: "logo",
    sourceUri: "file:///media/logo.png",
  });
  builder.withTrack("video", { id: "video-1" });
  builder.withTrack("graphic", { id: "g", order: 3 });
  builder.withClip("video-1", "lecture", {
    id: "shot",
    timelineStartUs: 0,
    timelineDurationUs: 4_000_000,
    sourceStartUs: 0,
    sourceDurationUs: 4_000_000,
  });
  builder.withClip("g", "logo", {
    id: "logo-clip",
    timelineStartUs: 0,
    timelineDurationUs: 4_000_000,
    transform: {
      x: 0.3,
      y: 0,
      scale: 0.25,
      rotationDeg: 0,
      cropTop: 0,
      cropRight: 0,
      cropBottom: 0,
      cropLeft: 0,
    },
  });
  builder.withClip("g", null, {
    id: "title",
    timelineStartUs: 0,
    timelineDurationUs: 4_000_000,
    generatedContent: {
      type: "text",
      text: "Fractions",
      style: {
        fontFamily: "sans-serif",
        fontSizePx: 40,
        color: "#fff",
        backgroundColor: null,
        align: "center",
      },
      textStyle: { ...BASE_TEXT_STYLE, fontSizePx: 100, shadow: null },
    },
  } as Partial<ClipV1>);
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
  // The Preview is shown at half size: 960 x 540 screen pixels for the 1920 x 1080 canvas.
  const layer = screen.getByTestId("overlay-layer");
  layer.getBoundingClientRect = () =>
    ({ left: 0, top: 0, width: 960, height: 540, right: 960, bottom: 540 }) as DOMRect;
  return { client, store, layer };
}

function sent(client: FakeServiceClient): EditCommandV1[] {
  return client
    .callsTo("applyCommand")
    .map((call) => (call.args[1] as { command: EditCommandV1 }).command);
}

function clipOf(store: ReturnType<typeof createEditorStore>, clipId: string) {
  const snapshot = store.getState().project.snapshot;
  return snapshot?.variants[snapshot.activeVariantId]?.tracks
    .flatMap((track) => track.clips)
    .find((clip) => clip.id === clipId);
}

describe("overlay handles on the Preview", () => {
  it("selects the overlay clicked in the Preview and frames it", async () => {
    const { store, layer } = await open();
    expect(screen.queryByTestId("overlay-frame")).toBeNull();
    // The logo is centred at 0.8 of the width; the title in the middle.
    fireEvent.pointerDown(layer, { button: 0, clientX: 0.8 * 960, clientY: 270 });
    expect(store.getState().selection.clips).toEqual([{ trackId: "g", clipId: "logo-clip" }]);
    const frame = screen.getByTestId("overlay-frame");
    expect(frame.style.left).toBe("80%");
    expect(frame.style.width).toBe("25%");
    expect(frame.getAttribute("aria-label")).toMatch(/^logo\.png, picture\. Drag to move it/);
    fireEvent.pointerDown(layer, { button: 0, clientX: 480, clientY: 270 });
    expect(store.getState().selection.clips).toEqual([{ trackId: "g", clipId: "title" }]);
    // Clicking where there is no overlay clears the selection.
    fireEvent.pointerDown(layer, { button: 0, clientX: 20, clientY: 20 });
    expect(store.getState().selection.clips).toEqual([]);
  });

  it("moves with snapping, showing the place during the drag, as one edit at the end", async () => {
    const { client, store } = await open();
    act(() => store.setSelection([{ trackId: "g", clipId: "logo-clip" }]));
    const frame = screen.getByTestId("overlay-frame");
    fireEvent.pointerDown(frame, { pointerId: 1, button: 0, clientX: 768, clientY: 270 });
    // 50 screen pixels left: 100 canvas pixels.
    fireEvent.pointerMove(frame, { pointerId: 1, clientX: 718, clientY: 270 });
    expect(store.getState().overlayDraft?.transform.x).toBeCloseTo(0.3 - 100 / 1920, 6);
    expect(screen.getByTestId("overlay-guide").dataset["axis"]).toBe("y");
    expect(sent(client)).toEqual([]);
    // Near the centre line: it snaps there.
    fireEvent.pointerMove(frame, { pointerId: 1, clientX: 768 - 0.3 * 960 + 3, clientY: 270 });
    expect(store.getState().overlayDraft?.transform.x).toBe(0);
    expect(screen.getAllByTestId("overlay-guide").map((guide) => guide.dataset["axis"])).toEqual([
      "x",
      "y",
    ]);
    fireEvent.pointerUp(frame, { pointerId: 1, clientX: 768 - 0.3 * 960 + 3, clientY: 270 });
    expect(store.getState().overlayDraft).toBeNull();
    expect(screen.queryByTestId("overlay-guide")).toBeNull();
    await waitFor(() => expect(clipOf(store, "logo-clip")?.transform?.x).toBe(0));
    expect(sent(client)).toEqual([
      expect.objectContaining({
        type: "set_clip_transform",
        trackId: "g",
        clipId: "logo-clip",
        transform: expect.objectContaining({ x: 0, y: 0, scale: 0.25 }),
        opacity: 1,
      }),
    ]);
  });

  it("resizes from a corner and rotates with the round handle", async () => {
    const { client, store } = await open();
    act(() => store.setSelection([{ trackId: "g", clipId: "logo-clip" }]));
    const frame = screen.getByTestId("overlay-frame");
    const corner = frame.querySelector('[data-corner="se"]')!;
    // The box is 480 x 270 canvas pixels around (1536, 540): its corner on screen is at
    // (888, 337.5). Twice as far from the centre doubles the size.
    fireEvent.pointerDown(corner, { pointerId: 2, button: 0, clientX: 888, clientY: 337.5 });
    fireEvent.pointerMove(corner, { pointerId: 2, clientX: 1008, clientY: 405 });
    fireEvent.pointerUp(corner, { pointerId: 2, clientX: 1008, clientY: 405 });
    await waitFor(() => expect(clipOf(store, "logo-clip")?.transform?.scale).toBe(0.5));

    const rotate = screen.getByTestId("overlay-rotate");
    fireEvent.pointerDown(rotate, { pointerId: 3, button: 0, clientX: 768, clientY: 100 });
    fireEvent.pointerMove(rotate, { pointerId: 3, clientX: 900, clientY: 272, shiftKey: true });
    fireEvent.pointerUp(rotate, { pointerId: 3, clientX: 900, clientY: 272 });
    await waitFor(() => expect(clipOf(store, "logo-clip")?.transform?.rotationDeg).toBe(90));
    expect(sent(client).map((command) => command.type)).toEqual([
      "set_clip_transform",
      "set_clip_transform",
    ]);
  });

  it("nudges with arrow keys as one edit once they rest, and opens text with Enter", async () => {
    const { client, store } = await open();
    act(() => store.setSelection([{ trackId: "g", clipId: "title" }]));
    const frame = screen.getByTestId("overlay-frame");
    frame.focus();
    fireEvent.keyDown(frame, { key: "ArrowRight", shiftKey: true });
    fireEvent.keyDown(frame, { key: "ArrowRight", shiftKey: true });
    fireEvent.keyDown(frame, { key: "ArrowUp" });
    // The playhead did not move.
    expect(store.getState().playheadUs).toBe(0);
    expect(screen.getByText("At 20, -1 pixels from the centre, 100% size.")).toBeTruthy();
    await waitFor(() => expect(sent(client)).toHaveLength(1), { timeout: 2_000 });
    expect(clipOf(store, "title")?.transform?.x).toBeCloseTo(20 / 1920, 7);
    expect(clipOf(store, "title")?.transform?.y).toBeCloseTo(-1 / 1080, 7);

    fireEvent.keyDown(frame, { key: "Enter" });
    expect(screen.getByRole("tab", { name: "Text" })).toHaveProperty("ariaSelected", "true");
    expect(document.activeElement?.getAttribute("data-text-editor")).toBe("");
  });

  it("has numeric fields for position, size, rotation, and opacity", async () => {
    const { client, store } = await open();
    act(() => store.setSelection([{ trackId: "g", clipId: "title" }]));
    fireEvent.doubleClick(screen.getByTestId("overlay-frame"));
    const fields = within(screen.getByTestId("placement-fields"));
    const set = (name: string, value: string) => {
      const input = fields.getByRole("spinbutton", { name });
      fireEvent.change(input, { target: { value } });
      fireEvent.blur(input);
    };
    set("Across (pixels from centre)", "-192");
    await waitFor(() => expect(clipOf(store, "title")?.transform?.x).toBe(-0.1));
    set("Size (%)", "150");
    await waitFor(() => expect(clipOf(store, "title")?.transform?.scale).toBe(1.5));
    set("Rotation (degrees)", "-30");
    await waitFor(() => expect(clipOf(store, "title")?.transform?.rotationDeg).toBe(-30));
    set("Opacity (%)", "40");
    await waitFor(() => expect(clipOf(store, "title")?.opacity).toBe(0.4));
    expect(sent(client)).toHaveLength(4);
  });

  it("hides the handles while playing", async () => {
    const { store } = await open();
    act(() => store.setSelection([{ trackId: "g", clipId: "title" }]));
    expect(screen.getByTestId("overlay-frame")).toBeTruthy();
    act(() => store.setPreviewStatus("playing"));
    expect(screen.queryByTestId("overlay-frame")).toBeNull();
  });
});
