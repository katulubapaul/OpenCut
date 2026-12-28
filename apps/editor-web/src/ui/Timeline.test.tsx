// @vitest-environment jsdom
import type { EditCommandV1, ProjectSnapshotV1, SourceAssetV1 } from "@opencut/contracts";
import { ProjectBuilder } from "@opencut/test-fixtures/builders";
import { MEDIA_FIXTURES } from "@opencut/test-fixtures/media";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import { createCoreCommandRegistry } from "../commands/core-commands.js";
import { createEditorStore } from "../store/editor-store.js";
import { FakeServiceClient, sequentialIds } from "../test-support/fake-service.js";
import { installPointerEvents } from "../test-support/pointer-events.js";
import { fakePreviewEnvironment } from "../test-support/fake-preview.js";
import { App } from "./App.js";

installPointerEvents();

afterEach(() => {
  cleanup();
});

function videoAsset(builder: ProjectBuilder, id: string, durationUs: number) {
  return builder.withAsset(MEDIA_FIXTURES.youtubeImage, {
    id,
    kind: "video",
    sourceUri: `file:///media/${id}.mp4`,
    probe: { ...MEDIA_FIXTURES.youtubeImage.expectedProbe, durationUs },
  });
}

/** Lesson: clip-a at 0-2 s and clip-b at 3-4 s on Video 1, of a 10 s video asset. */
function lessonSnapshot(): ProjectSnapshotV1 {
  const builder = new ProjectBuilder("timeline-ui").named("Lesson");
  videoAsset(builder, "lecture", 10_000_000);
  builder.withAsset(MEDIA_FIXTURES.spokenAudio, {
    id: "voice",
    sourceUri: "file:///media/voice%20over.wav",
  });
  builder.withTrack("video", { id: "video-1" });
  builder.withTrack("audio", { id: "audio-1" });
  builder.withClip("video-1", "lecture", {
    id: "clip-a",
    timelineStartUs: 0,
    timelineDurationUs: 2_000_000,
    sourceStartUs: 0,
    sourceDurationUs: 2_000_000,
  });
  builder.withClip("video-1", "lecture", {
    id: "clip-b",
    timelineStartUs: 3_000_000,
    timelineDurationUs: 1_000_000,
    sourceStartUs: 5_000_000,
    sourceDurationUs: 1_000_000,
  });
  return builder.build();
}

async function openEditor(snapshot = lessonSnapshot()) {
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

function sentCommands(client: FakeServiceClient): EditCommandV1[] {
  return client
    .callsTo("applyCommand")
    .map((call) => (call.args[1] as { command: EditCommandV1 }).command);
}

function clipButton(name: RegExp | string) {
  return screen.getByRole("button", { name });
}

function clipsOn(store: ReturnType<typeof createEditorStore>, trackId: string) {
  const snapshot = store.getState().project.snapshot;
  const variant = snapshot?.variants[snapshot.activeVariantId];
  return variant?.tracks.find((track) => track.id === trackId)?.clips ?? [];
}

/** Gives each track row a layout box, since jsdom does no layout. */
function layOutTracks(): void {
  const rows = document.querySelectorAll<HTMLElement>(".timeline-track");
  rows.forEach((row, index) => {
    row.getBoundingClientRect = () =>
      ({
        top: 100 + index * 50,
        bottom: 150 + index * 50,
        height: 50,
        left: 0,
        right: 2000,
        width: 2000,
      }) as DOMRect;
  });
}

describe("Timeline", () => {
  it("shows tracks and clips with labels and positions from the zoom level", async () => {
    await openEditor();

    const video = screen.getByRole("group", { name: "Video 1 track" });
    expect(
      within(screen.getByRole("group", { name: "Audio 1 track" })).queryAllByRole("button"),
    ).toEqual([]);
    const clip = within(video).getByRole("button", {
      name: "lecture.mp4, video clip, 3.000 seconds to 4.000 seconds",
    });
    // 80 px per second by default.
    expect(clip.style.left).toBe("240px");
    expect(clip.style.width).toBe("80px");
    expect(clip.getAttribute("aria-pressed")).toBe("false");
  });

  it("selects with click, adds with shift-click, and clears with Escape", async () => {
    const { store } = await openEditor();
    const first = clipButton(/^lecture\.mp4, video clip, 0\.000/);
    const second = clipButton(/^lecture\.mp4, video clip, 3\.000/);

    fireEvent.click(first);
    expect(first.getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(second, { shiftKey: true });
    expect(store.getState().selection.clips.map((ref) => ref.clipId)).toEqual(["clip-a", "clip-b"]);
    fireEvent.click(second);
    expect(store.getState().selection.clips.map((ref) => ref.clipId)).toEqual(["clip-b"]);
    fireEvent.keyDown(second, { key: "Escape" });
    expect(store.getState().selection.clips).toEqual([]);
  });

  it("splits under the playhead, duplicates, trims, and nudges from the keyboard", async () => {
    const { client, store } = await openEditor();
    act(() => store.setPlayhead(1_000_000));

    fireEvent.keyDown(window, { key: "s" });
    await waitFor(() => expect(sentCommands(client)).toHaveLength(1));
    expect(sentCommands(client)[0]).toMatchObject({
      type: "split_clip",
      clipId: "clip-a",
      splitAtUs: 1_000_000,
    });

    act(() => store.setSelection([{ trackId: "video-1", clipId: "clip-b" }]));
    fireEvent.keyDown(window, { key: "d", ctrlKey: true });
    await waitFor(() => expect(sentCommands(client)).toHaveLength(2));
    expect(sentCommands(client)[1]).toMatchObject({
      type: "duplicate_clip",
      clipId: "clip-b",
      timelineStartUs: 4_000_000,
    });
    // The duplicate becomes the selection.
    const duplicateId = store.getState().selection.clips[0]?.clipId ?? "";
    expect(clipsOn(store, "video-1").some((clip) => clip.id === duplicateId)).toBe(true);

    act(() => {
      store.setSelection([{ trackId: "video-1", clipId: "clip-b" }]);
      store.setPlayhead(3_500_000);
    });
    fireEvent.keyDown(window, { key: "]" });
    await waitFor(() => expect(sentCommands(client)).toHaveLength(3));
    expect(clipsOn(store, "video-1").find((clip) => clip.id === "clip-b")).toMatchObject({
      timelineStartUs: 3_000_000,
      timelineDurationUs: 500_000,
    });

    fireEvent.keyDown(window, { key: "ArrowRight", altKey: true, shiftKey: true });
    await waitFor(() => expect(sentCommands(client)).toHaveLength(4));
    expect(sentCommands(client)[3]).toMatchObject({
      type: "move_clip",
      timelineStartUs: 4_000_000,
    });

    fireEvent.keyDown(window, { key: "ArrowDown", altKey: true });
    await waitFor(() => expect(sentCommands(client)).toHaveLength(5));
    expect(sentCommands(client)[4]).toMatchObject({
      type: "move_clip",
      sourceTrackId: "video-1",
      targetTrackId: "audio-1",
    });
    expect(store.getState().selection.clips).toEqual([{ trackId: "audio-1", clipId: "clip-b" }]);
  });

  it("drags a clip to a new time and track, snapping to nearby edges", async () => {
    const { client, store } = await openEditor();
    layOutTracks();
    const clip = clipButton(/^lecture\.mp4, video clip, 3\.000/);

    // Drag 1.02 s left: the start would land 20 ms after clip-a's end, inside the snap threshold.
    fireEvent.pointerDown(clip, { pointerId: 1, button: 0, clientX: 500, clientY: 120 });
    fireEvent.pointerMove(clip, { pointerId: 1, clientX: 418.4, clientY: 170 });
    expect(screen.getByTestId("snap-guide").style.left).toBe("160px");
    expect(
      within(screen.getByRole("group", { name: "Audio 1 track" })).getByTestId("drag-ghost").style
        .left,
    ).toBe("160px");
    fireEvent.pointerUp(clip, { pointerId: 1, clientX: 418.4, clientY: 170 });
    fireEvent.click(clip);

    await waitFor(() => expect(sentCommands(client)).toHaveLength(1));
    expect(sentCommands(client)[0]).toEqual({
      type: "move_clip",
      variantId: store.getState().project.snapshot?.activeVariantId,
      sourceTrackId: "video-1",
      targetTrackId: "audio-1",
      clipId: "clip-b",
      timelineStartUs: 2_000_000,
    });
    // The click that ends a drag does not toggle selection.
    expect(store.getState().selection.clips).toEqual([{ trackId: "audio-1", clipId: "clip-b" }]);
  });

  it("does not snap when snapping is off", async () => {
    const { client } = await openEditor();
    fireEvent.click(screen.getByRole("button", { name: "Snapping" }));
    expect(screen.getByRole("button", { name: "Snapping" }).getAttribute("aria-pressed")).toBe(
      "false",
    );
    const clip = clipButton(/^lecture\.mp4, video clip, 3\.000/);
    fireEvent.pointerDown(clip, { pointerId: 1, button: 0, clientX: 500, clientY: 0 });
    fireEvent.pointerMove(clip, { pointerId: 1, clientX: 418.4, clientY: 0 });
    expect(screen.queryByTestId("snap-guide")).toBeNull();
    fireEvent.pointerUp(clip, { pointerId: 1, clientX: 418.4, clientY: 0 });
    await waitFor(() => expect(sentCommands(client)).toHaveLength(1));
    expect(sentCommands(client)[0]).toMatchObject({ timelineStartUs: 1_980_000 });
  });

  it("trims a clip end by dragging its handle, within the source asset", async () => {
    const { client, store } = await openEditor();
    const clip = clipButton(/^lecture\.mp4, video clip, 3\.000/);
    const handle = clip.querySelector('[data-edge="end"]');
    if (handle === null) throw new Error("No end handle");

    fireEvent.pointerDown(handle, { pointerId: 2, button: 0, clientX: 320, clientY: 0 });
    // Far past the 10 s asset: the end is clamped at the 5 s source start + 5 s left.
    fireEvent.pointerMove(handle, { pointerId: 2, clientX: 2000, clientY: 0 });
    fireEvent.pointerUp(clip, { pointerId: 2, clientX: 2000, clientY: 0 });

    await waitFor(() => expect(sentCommands(client)).toHaveLength(1));
    expect(clipsOn(store, "video-1").find((item) => item.id === "clip-b")).toMatchObject({
      timelineStartUs: 3_000_000,
      timelineDurationUs: 5_000_000,
      sourceStartUs: 5_000_000,
      sourceDurationUs: 5_000_000,
    });
  });

  it("treats a press without movement as a click", async () => {
    const { client, store } = await openEditor();
    const clip = clipButton(/^lecture\.mp4, video clip, 0\.000/);
    fireEvent.pointerDown(clip, { pointerId: 1, button: 0, clientX: 50, clientY: 0 });
    fireEvent.pointerMove(clip, { pointerId: 1, clientX: 51, clientY: 1 });
    fireEvent.pointerUp(clip, { pointerId: 1, clientX: 51, clientY: 1 });
    fireEvent.click(clip);
    expect(sentCommands(client)).toEqual([]);
    expect(store.getState().selection.clips).toEqual([{ trackId: "video-1", clipId: "clip-a" }]);
  });

  it("zooms with buttons and shortcuts and moves the playhead from the ruler", async () => {
    const { store } = await openEditor();
    const view = screen.getByRole("toolbar", { name: "Timeline view" });
    fireEvent.click(within(view).getByRole("button", { name: "Zoom in" }));
    expect(screen.getByTestId("timeline-summary").textContent).toContain("Zoom 160 pixels");
    expect(clipButton(/^lecture\.mp4, video clip, 3\.000/).style.left).toBe("480px");
    fireEvent.keyDown(window, { key: "-" });
    fireEvent.keyDown(window, { key: "-" });
    expect(screen.getByTestId("timeline-summary").textContent).toContain("Zoom 40 pixels");

    const ruler = screen.getByRole("slider", { name: "Playhead" });
    ruler.getBoundingClientRect = () => ({ left: 10, top: 0, width: 1000, height: 20 }) as DOMRect;
    fireEvent.pointerDown(ruler, { pointerId: 3, clientX: 110 });
    // 100 px at 40 px per second.
    expect(store.getState().playheadUs).toBe(2_500_000);
    expect(ruler.getAttribute("aria-valuenow")).toBe("2500000");
    expect(ruler.getAttribute("aria-valuetext")).toBe("2.500 seconds of 4.000 seconds");

    ruler.focus();
    fireEvent.keyDown(ruler, { key: "ArrowRight", shiftKey: true });
    expect(store.getState().playheadUs).toBe(3_500_000);
    fireEvent.keyDown(ruler, { key: "ArrowLeft" });
    expect(store.getState().playheadUs).toBe(3_466_667);
  });
});

describe("Unavailable media and edit feedback", () => {
  it("marks each clip whose media is missing and lists them", async () => {
    const snapshot = lessonSnapshot();
    const lecture = snapshot.assets["lecture"] as SourceAssetV1;
    snapshot.assets["lecture"] = { ...lecture, availability: "missing" };
    const { store } = await openEditor(snapshot);

    const alert = screen.getByTestId("unavailable-media");
    expect(alert.getAttribute("role")).toBe("alert");
    expect(within(alert).getByText(/2 clips use media that cannot be played/)).toBeTruthy();
    const items = within(alert)
      .getAllByRole("button")
      .map((item) => item.textContent);
    expect(items).toEqual([
      "lecture.mp4 on Video 1 at 00:00.000: media missing",
      "lecture.mp4 on Video 1 at 00:03.000: media missing",
    ]);
    const clip = clipButton(
      "lecture.mp4, video clip, 3.000 seconds to 4.000 seconds, media missing",
    );
    expect(within(clip).getByText("media missing")).toBeTruthy();

    fireEvent.click(within(alert).getAllByRole("button")[1] as HTMLElement);
    expect(store.getState().selection.clips).toEqual([{ trackId: "video-1", clipId: "clip-b" }]);
    expect(store.getState().playheadUs).toBe(3_000_000);
  });

  it("shows no marker when all media is available", async () => {
    await openEditor();
    expect(screen.queryByTestId("unavailable-media")).toBeNull();
  });

  it("announces undo and redo and shows edits before the service answers", async () => {
    const { client, store } = await openEditor();
    let open: () => void = () => undefined;
    client.applyGate = new Promise<void>((resolve) => (open = resolve));
    act(() => store.setSelection([{ trackId: "video-1", clipId: "clip-b" }]));
    fireEvent.keyDown(window, { key: "ArrowRight", altKey: true, shiftKey: true });
    // The clip moves before the service confirms.
    await waitFor(() =>
      expect(clipButton(/^lecture\.mp4, video clip, 4\.000/).style.left).toBe("320px"),
    );
    expect(screen.getByText(/Revision 0 \(1 pending\)/)).toBeTruthy();
    await act(async () => {
      open();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    client.applyGate = null;
    expect(screen.getByText("Revision 1")).toBeTruthy();

    fireEvent.keyDown(window, { key: "z", ctrlKey: true });
    await waitFor(() =>
      expect(screen.getByTestId("edit-announcement").textContent).toBe("Undid move clip."),
    );
    expect(screen.getByTestId("edit-announcement").getAttribute("aria-live")).toBe("polite");
  });
});

describe("Media bin", () => {
  it("adds an asset at the playhead and selects the new clip", async () => {
    const { client, store } = await openEditor();
    act(() => store.setPlayhead(4_000_000));
    const assets = screen.getByRole("list", { name: "Source assets" });
    expect(within(assets).getByText("voice over.wav")).toBeTruthy();

    fireEvent.click(within(assets).getByRole("button", { name: "Add voice over.wav to timeline" }));

    await waitFor(() => expect(sentCommands(client)).toHaveLength(1));
    expect(sentCommands(client)[0]).toMatchObject({
      type: "add_clip",
      trackId: "audio-1",
      clip: { assetId: "voice", timelineStartUs: 4_000_000, timelineDurationUs: 250_000 },
    });
    const selected = store.getState().selection.clips;
    expect(selected).toHaveLength(1);
    expect(clipsOn(store, "audio-1").map((clip) => clip.id)).toEqual([selected[0]?.clipId]);
  });

  it("disables adding a missing asset and says why", async () => {
    const snapshot = lessonSnapshot();
    const lecture = snapshot.assets["lecture"] as SourceAssetV1;
    snapshot.assets["lecture"] = { ...lecture, availability: "missing" };
    await openEditor(snapshot);

    const add = screen.getByRole("button", { name: "Add lecture.mp4 to timeline" });
    expect(add).toHaveProperty("disabled", true);
    const reason = document.getElementById(add.getAttribute("aria-describedby") ?? "");
    expect(reason?.textContent).toBe(
      "The source file is missing or unsupported, so it cannot be added.",
    );
    expect(document.querySelector('[data-clip-id="clip-a"]')?.getAttribute("data-missing")).toBe(
      "true",
    );
  });

  it("imports files, lists new assets, and keeps rejected files and reasons visible", async () => {
    const { client } = await openEditor();
    const builder = new ProjectBuilder("imported");
    const slides = videoAsset(builder, "slides", 3_000_000);
    client.importResult = {
      revision: 1,
      accepted: [{ index: 0, displayName: "slides.mp4", status: "created", asset: slides }],
      rejected: [
        {
          index: 1,
          displayName: "notes.txt",
          code: "MEDIA_UNSUPPORTED_FORMAT",
          message: 'The file format "tty" is not supported.',
          details: null,
        },
      ],
    };

    const field = screen.getByLabelText("Files to import");
    fireEvent.change(field, { target: { value: "/media/slides.mp4\n\n /media/notes.txt " } });
    fireEvent.click(screen.getByRole("button", { name: "Import" }));

    await waitFor(() =>
      expect(screen.getByTestId("import-status").textContent).toBe("Imported 1, rejected 1."),
    );
    expect(client.callsTo("importAssets")[0]?.args[1]).toMatchObject({
      sourceUris: ["/media/slides.mp4", "/media/notes.txt"],
    });
    expect(
      within(screen.getByRole("list", { name: "Source assets" })).getByText("slides.mp4"),
    ).toBeTruthy();
    expect(screen.getByRole("list", { name: "Rejected files" }).textContent).toBe(
      'notes.txt: The file format "tty" is not supported.',
    );
    // Rejected paths stay in the field so the Creator can fix them.
    expect((field as HTMLTextAreaElement).value).toContain("notes.txt");
  });
});
