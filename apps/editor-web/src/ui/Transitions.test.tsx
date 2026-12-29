// @vitest-environment jsdom
import type { EditCommandV1, ProjectSnapshotV1, TransitionV1 } from "@opencut/contracts";
import { ProjectBuilder } from "@opencut/test-fixtures/builders";
import { MEDIA_FIXTURES } from "@opencut/test-fixtures/media";
import {
  act,
  cleanup,
  createEvent,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createCoreCommandRegistry } from "../commands/core-commands.js";
import { createEditorStore } from "../store/editor-store.js";
import { FakeServiceClient, sequentialIds } from "../test-support/fake-service.js";
import { fakePreviewEnvironment } from "../test-support/fake-preview.js";
import { showTool } from "../test-support/inspector.js";
import { installPointerEvents } from "../test-support/pointer-events.js";
import { DEFAULT_ZOOM_INDEX, pxPerSecondAt } from "../timeline/timeline-geometry.js";
import { App } from "./App.js";

installPointerEvents();

beforeEach(() => {
  localStorage.clear();
});

afterEach(() => {
  cleanup();
});

const PX_PER_SECOND = pxPerSecondAt(DEFAULT_ZOOM_INDEX);

/**
 * "Intro" 0-2 s and "Main" 2-4 s on Video 1 meet at a Cut at 2 s; both come from the
 * middle of 10 s videos, so they have Handles. "Outro" 5-6 s stands alone.
 */
function lesson(transitions: readonly TransitionV1[] = []): ProjectSnapshotV1 {
  const builder = new ProjectBuilder("transitions-ui").named("Lesson");
  for (const id of ["intro", "main", "outro"]) {
    builder.withAsset(MEDIA_FIXTURES.youtubeImage, {
      id,
      kind: "video",
      sourceUri: `file:///media/${id}.mp4`,
      probe: { ...MEDIA_FIXTURES.youtubeImage.expectedProbe, durationUs: 10_000_000 },
    });
  }
  builder.withTrack("video", { id: "video-1" });
  builder.withTrack("audio", { id: "audio-1" });
  for (const [id, start, length] of [
    ["intro", 0, 2],
    ["main", 2, 2],
    ["outro", 5, 1],
  ] as const) {
    builder.withClip("video-1", id, {
      id: `${id}-clip`,
      timelineStartUs: start * 1_000_000,
      timelineDurationUs: length * 1_000_000,
      sourceStartUs: 1_000_000,
      sourceDurationUs: length * 1_000_000,
    });
  }
  const snapshot = builder.build();
  const variant = snapshot.variants[snapshot.activeVariantId]!;
  snapshot.variants[snapshot.activeVariantId] = {
    ...variant,
    tracks: variant.tracks.map((track) =>
      track.id === "video-1" ? { ...track, transitions: [...transitions] } : track,
    ),
  };
  return snapshot;
}

const wipe: TransitionV1 = {
  id: "t1",
  kind: "wipe_left",
  fromClipId: "intro-clip",
  toClipId: "main-clip",
  durationUs: 500_000,
  easing: "ease_in_out",
  audioCrossfade: true,
};

async function open(snapshot = lesson()) {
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
  return { client, store };
}

function sent(client: FakeServiceClient): EditCommandV1[] {
  return client
    .callsTo("applyCommand")
    .map((call) => (call.args[1] as { command: EditCommandV1 }).command);
}

function transitionsOf(store: ReturnType<typeof createEditorStore>) {
  const snapshot = store.getState().project.snapshot;
  return (
    snapshot?.variants[snapshot.activeVariantId]?.tracks.find((track) => track.id === "video-1")
      ?.transitions ?? []
  );
}

const panel = () => screen.getByRole("region", { name: "Transitions" });

describe("Transitions tab", () => {
  it("asks for a clip first, and offers the places around the selected clip", async () => {
    const { store } = await open();
    showTool("Transitions");
    expect(within(panel()).getByTestId("transition-target-hint").textContent).toMatch(
      /^Select a clip on a video or graphics track/,
    );
    // Without a place, choosing a kind does nothing.
    expect(within(panel()).getByRole("button", { name: "Wipe left" })).toHaveProperty(
      "ariaDisabled",
      "true",
    );
    act(() => store.setSelection([{ trackId: "video-1", clipId: "intro-clip" }]));
    const where = within(panel()).getByRole("group", { name: "Where" });
    expect(
      within(where)
        .getAllByRole("radio")
        .map((radio) => radio.parentElement?.textContent),
    ).toEqual(["Fade in at the start", "Cut to main.mp4"]);
    // The Cut is chosen first.
    expect(within(where).getByRole("radio", { name: "Cut to main.mp4" })).toHaveProperty(
      "checked",
      true,
    );
  });

  it("adds a Transition at the Cut, then changes and removes it, each one undoable edit", async () => {
    const { client, store } = await open();
    showTool("Transitions");
    act(() => store.setSelection([{ trackId: "video-1", clipId: "intro-clip" }]));
    fireEvent.click(within(panel()).getByRole("button", { name: "Wipe left" }));
    await waitFor(() => expect(transitionsOf(store)).toHaveLength(1));
    expect(sent(client).at(-1)).toEqual({
      type: "set_transition",
      variantId: expect.any(String),
      trackId: "video-1",
      transition: {
        id: expect.stringMatching(/^new-/),
        kind: "wipe_left",
        fromClipId: "intro-clip",
        toClipId: "main-clip",
        durationUs: 500_000,
        easing: "ease_in_out",
        audioCrossfade: true,
      },
    });
    expect(within(panel()).getByTestId("transition-place").textContent).toBe(
      "Wipe left transition, 0.5 seconds, ease in and out, between intro.mp4 and main.mp4",
    );
    const wipes = within(panel()).getByRole("region", { name: "Wipes" });
    expect(within(wipes).getByRole("button", { name: "Wipe left" })).toHaveProperty(
      "ariaPressed",
      "true",
    );

    // A longer duration than the Handles allow is limited, and the panel says so.
    const duration = within(panel()).getByRole("spinbutton", { name: "Duration (seconds)" });
    fireEvent.change(duration, { target: { value: "9" } });
    fireEvent.blur(duration);
    await waitFor(() => expect(transitionsOf(store)[0]?.durationUs).toBe(2_000_000));
    expect(within(panel()).getByTestId("transition-limit").textContent).toBe(
      "This is the longest possible here: 2 seconds, limited by the media around the cut.",
    );

    fireEvent.change(within(panel()).getByRole("combobox", { name: "Easing" }), {
      target: { value: "bounce" },
    });
    await waitFor(() => expect(transitionsOf(store)[0]?.easing).toBe("bounce"));
    fireEvent.click(
      within(panel()).getByRole("checkbox", { name: "Blend the sound across the cut" }),
    );
    await waitFor(() => expect(transitionsOf(store)[0]?.audioCrossfade).toBe(false));
    // Another kind keeps the settings.
    fireEvent.click(
      within(within(panel()).getByRole("region", { name: "Shapes" })).getByRole("button", {
        name: "Circle open",
      }),
    );
    await waitFor(() =>
      expect(transitionsOf(store)[0]).toMatchObject({
        id: (sent(client)[0] as { transition: TransitionV1 }).transition.id,
        kind: "circle_open",
        durationUs: 2_000_000,
        easing: "bounce",
        audioCrossfade: false,
      }),
    );

    fireEvent.click(within(panel()).getByRole("button", { name: "Remove transition" }));
    await waitFor(() => expect(transitionsOf(store)).toEqual([]));
    expect(sent(client).map((command) => command.type)).toEqual([
      "set_transition",
      "set_transition",
      "set_transition",
      "set_transition",
      "set_transition",
      "remove_transition",
    ]);
  });

  it("adds fades at clip edges, and applies one Transition to every Cut of the Track", async () => {
    const { client, store } = await open(lesson([wipe]));
    showTool("Transitions");
    act(() => store.setSelection([{ trackId: "video-1", clipId: "outro-clip" }]));
    const where = within(panel()).getByRole("group", { name: "Where" });
    fireEvent.click(within(where).getByRole("radio", { name: "Fade out at the end" }));
    fireEvent.click(within(panel()).getByRole("button", { name: "Fade through black" }));
    await waitFor(() => expect(transitionsOf(store)).toHaveLength(2));
    expect(transitionsOf(store)[1]).toMatchObject({
      kind: "fade_black",
      fromClipId: "outro-clip",
      toClipId: null,
    });
    expect(within(panel()).getByRole("checkbox", { name: "Fade the sound too" })).toBeTruthy();

    act(() => store.setSelection([{ trackId: "video-1", clipId: "main-clip" }]));
    fireEvent.click(within(panel()).getByRole("button", { name: "Use on every cut of Video 1" }));
    await waitFor(() =>
      expect(sent(client).at(-1)).toMatchObject({
        type: "apply_transition_to_track",
        trackId: "video-1",
        kind: "wipe_left",
        durationUs: 500_000,
      }),
    );
  });

  it("searches, filters by group, and remembers recently used kinds", async () => {
    const { store } = await open();
    showTool("Transitions");
    const search = within(panel()).getByRole("searchbox", { name: "Search transitions" });
    fireEvent.change(search, { target: { value: "circle" } });
    expect(within(panel()).getByText("3 transitions.")).toBeTruthy();
    const names = () =>
      within(panel())
        .getAllByRole("button", { name: /./ })
        .map((button) => button.textContent)
        .filter((name) => name !== "");
    expect(names()).toEqual(["Circle crop", "Circle open", "Circle close"]);
    fireEvent.change(search, { target: { value: "" } });
    fireEvent.change(within(panel()).getByRole("combobox", { name: "Group" }), {
      target: { value: "slides" },
    });
    expect(within(panel()).getByText("12 transitions.")).toBeTruthy();
    fireEvent.change(within(panel()).getByRole("combobox", { name: "Group" }), {
      target: { value: "all" },
    });
    expect(within(panel()).getByText("58 transitions.")).toBeTruthy();

    act(() => store.setSelection([{ trackId: "video-1", clipId: "intro-clip" }]));
    fireEvent.click(within(panel()).getByRole("button", { name: "Pixelize" }));
    fireEvent.click(within(panel()).getByRole("button", { name: "Radial" }));
    const recent = within(panel()).getByRole("region", { name: "Recently used transitions" });
    expect(
      within(recent)
        .getAllByRole("button")
        .map((button) => button.textContent),
    ).toEqual(["Radial", "Pixelize"]);
    expect(JSON.parse(localStorage.getItem("opencut.recentTransitions") ?? "[]")).toEqual([
      "radial",
      "pixelize",
    ]);
  });
});

/** Fires a drag event with a pointer position (jsdom has no DragEvent). */
function drag(
  type: "dragOver" | "drop",
  target: Element,
  clientX: number,
  dataTransfer: Record<string, unknown>,
): void {
  const event = createEvent[type](target, { dataTransfer });
  Object.defineProperty(event, "clientX", { value: clientX });
  fireEvent(target, event);
}

describe("Transition markers on the Timeline", () => {
  const marker = () =>
    screen.getByRole("button", {
      name: "Wipe left transition, 0.5 seconds, ease in and out, between intro.mp4 and main.mp4",
    });

  it("shows each Transition across its Cut, as wide as its duration, and opens it", async () => {
    const { store } = await open(lesson([wipe]));
    const element = marker().parentElement!;
    expect(element.style.left).toBe(`${String(1.75 * PX_PER_SECOND)}px`);
    expect(element.style.width).toBe(`${String(0.5 * PX_PER_SECOND)}px`);
    fireEvent.click(marker());
    expect(store.getState().transitionTarget).toEqual({
      trackId: "video-1",
      fromClipId: "intro-clip",
      toClipId: "main-clip",
    });
    expect(screen.getByRole("tab", { name: "Transitions" })).toHaveProperty("ariaSelected", "true");
    expect(element.dataset["selected"]).toBe("true");
  });

  it("changes the duration by dragging an edge, symmetric about the Cut", async () => {
    const { client, store } = await open(lesson([wipe]));
    const edge = marker().parentElement!.querySelector('[data-edge="end"]')!;
    fireEvent.pointerDown(edge, { pointerId: 3, button: 0, clientX: 2.25 * PX_PER_SECOND });
    fireEvent.pointerMove(edge, { pointerId: 3, clientX: 2.5 * PX_PER_SECOND });
    expect(screen.getByText(/^Transition length/).textContent).toBe("Transition length 00:01.000");
    fireEvent.pointerUp(edge, { pointerId: 3, clientX: 2.5 * PX_PER_SECOND });
    await waitFor(() => expect(transitionsOf(store)[0]?.durationUs).toBe(1_000_000));
    // Dragging past what the Handles allow stops at the longest possible.
    fireEvent.pointerDown(edge, { pointerId: 4, button: 0, clientX: 2.5 * PX_PER_SECOND });
    fireEvent.pointerMove(edge, { pointerId: 4, clientX: 9 * PX_PER_SECOND });
    fireEvent.pointerUp(edge, { pointerId: 4, clientX: 9 * PX_PER_SECOND });
    await waitFor(() => expect(transitionsOf(store)[0]?.durationUs).toBe(2_000_000));
    expect(sent(client).map((command) => command.type)).toEqual([
      "set_transition",
      "set_transition",
    ]);
  });

  it("removes a Transition with Delete, without deleting the selected clips", async () => {
    const { client, store } = await open(lesson([wipe]));
    act(() => store.setSelection([{ trackId: "video-1", clipId: "intro-clip" }]));
    fireEvent.keyDown(marker(), { key: "Delete" });
    await waitFor(() => expect(transitionsOf(store)).toEqual([]));
    expect(sent(client).map((command) => command.type)).toEqual(["remove_transition"]);
  });

  it("adds a Transition where a kind is dropped near a Cut", async () => {
    const { store } = await open();
    const row = screen.getByRole("group", { name: "Video 1 track" });
    const types = ["application/x-opencut-transition"];
    const dataTransfer = {
      types,
      dropEffect: "none",
      getData: (type: string) => (type === types[0] ? "slide_up" : ""),
    };
    // Far from any Cut: not a drop target.
    drag("dragOver", row, 3 * PX_PER_SECOND, dataTransfer);
    expect(screen.queryByTestId("transition-drop-target")).toBeNull();
    drag("dragOver", row, 2 * PX_PER_SECOND + 10, dataTransfer);
    expect(screen.getByTestId("transition-drop-target")).toBeTruthy();
    drag("drop", row, 2 * PX_PER_SECOND + 10, dataTransfer);
    await waitFor(() =>
      expect(transitionsOf(store)).toEqual([
        expect.objectContaining({
          kind: "slide_up",
          fromClipId: "intro-clip",
          toClipId: "main-clip",
          durationUs: 500_000,
        }),
      ]),
    );
    expect(screen.queryByTestId("transition-drop-target")).toBeNull();
    expect(screen.getByRole("tab", { name: "Transitions" })).toHaveProperty("ariaSelected", "true");
  });

  it("announces a Transition removed because an edit separated its clips", async () => {
    const { store } = await open(lesson([wipe]));
    const snapshot = store.getState().project.snapshot!;
    await act(() =>
      store.dispatchCommand({
        type: "move_clip",
        variantId: snapshot.activeVariantId,
        sourceTrackId: "video-1",
        clipId: "main-clip",
        targetTrackId: "video-1",
        timelineStartUs: 2_500_000,
      }),
    );
    expect(transitionsOf(store)).toEqual([]);
    expect(store.getState().editAnnouncement).toBe(
      "The Wipe left transition was removed because its clips no longer meet.",
    );
  });
});
