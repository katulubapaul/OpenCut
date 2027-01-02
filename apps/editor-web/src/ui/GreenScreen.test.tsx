// @vitest-environment jsdom
import { DEFAULT_CHROMA_KEY, type ProjectSnapshotV1 } from "@opencut/contracts";
import { ProjectBuilder } from "@opencut/test-fixtures/builders";
import { MEDIA_FIXTURES } from "@opencut/test-fixtures/media";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createCoreCommandRegistry } from "../commands/core-commands.js";
import { activeVariant, createEditorStore } from "../store/editor-store.js";
import { fakePreviewEnvironment } from "../test-support/fake-preview.js";
import { FakeServiceClient, sequentialIds } from "../test-support/fake-service.js";
import { showTool } from "../test-support/inspector.js";
import { App } from "./App.js";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const S = 1_000_000;

/** A presenter filmed on green (Video 2) over a slide (Video 1), 0-4 s. */
function lesson(withBackground = true): ProjectSnapshotV1 {
  const builder = new ProjectBuilder("key").named("Presenter");
  const probe = MEDIA_FIXTURES.youtubeImage.expectedProbe;
  builder.withAsset(MEDIA_FIXTURES.youtubeImage, {
    id: "presenter",
    kind: "video",
    probe: { ...probe, durationUs: 4 * S, streams: [{ ...probe.streams[0]!, kind: "video" }] },
  });
  builder.withAsset(MEDIA_FIXTURES.youtubeImage, { id: "slide" });
  builder.withTrack("video", { id: "v1", order: 0 });
  builder.withTrack("video", { id: "v2", order: 1 });
  if (withBackground) {
    builder.withClip("v1", "slide", {
      id: "bg",
      timelineStartUs: 0,
      timelineDurationUs: 4 * S,
      sourceStartUs: 0,
      sourceDurationUs: 4 * S,
    });
  }
  builder.withClip("v2", "presenter", {
    id: "me",
    timelineStartUs: 0,
    timelineDurationUs: 4 * S,
    sourceStartUs: 0,
    sourceDurationUs: 4 * S,
  });
  return builder.build();
}

async function open(withBackground = true) {
  const snapshot = lesson(withBackground);
  const client = new FakeServiceClient(snapshot);
  client.applyEdits = true;
  const store = createEditorStore({ client, createId: sequentialIds("k") });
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
  act(() => store.setSelection([{ trackId: "v2", clipId: "me" }]));
  return { store };
}

const group = () => screen.getByRole("group", { name: "Green screen" });
const keyOf = (store: ReturnType<typeof createEditorStore>) =>
  activeVariant(store.getState().project.snapshot)!
    .tracks.find((track) => track.id === "v2")!
    .clips.find((clip) => clip.id === "me")!.chromaKey;

describe("green screen", () => {
  it("turns on with a green backdrop, tunes it, switches to blue and turns off", async () => {
    const { store } = await open();
    fireEvent.click(within(group()).getByLabelText("Remove the backdrop colour"));
    await waitFor(() => expect(keyOf(store)).toEqual(DEFAULT_CHROMA_KEY));
    expect(within(group()).getByTestId("key-hint").textContent).toMatch(/^Raise/);

    const shades = within(group()).getByRole("slider", { name: /Shades removed/ });
    fireEvent.change(shades, { target: { value: "70" } });
    fireEvent.pointerUp(shades);
    fireEvent.keyUp(shades);
    fireEvent.blur(shades);
    await waitFor(() => expect(keyOf(store)?.similarity).toBe(70));

    fireEvent.click(within(group()).getByRole("button", { name: "Blue screen" }));
    await waitFor(() => expect(keyOf(store)?.color).toBe("#0047bb"));

    // A grey backdrop colour is refused: it would remove people too.
    fireEvent.change(within(group()).getByLabelText("Backdrop colour"), {
      target: { value: "#808080" },
    });
    expect(within(group()).getByRole("alert").textContent).toMatch(/almost grey/);
    expect(keyOf(store)?.color).toBe("#0047bb");

    fireEvent.click(within(group()).getByLabelText("Remove the backdrop colour"));
    await waitFor(() => expect(keyOf(store)).toBeUndefined());
  });

  it("picks the backdrop colour from the Preview", async () => {
    const { store } = await open();
    fireEvent.click(within(group()).getByLabelText("Remove the backdrop colour"));
    await waitFor(() => expect(keyOf(store)).toBeDefined());
    fireEvent.click(within(group()).getByRole("button", { name: "Pick from the Preview" }));
    expect(store.getState().keyColorPick).toEqual({ trackId: "v2", clipId: "me" });

    const canvas = document.querySelector("canvas.preview-canvas") as HTMLCanvasElement;
    canvas.width = 1600;
    canvas.height = 900;
    vi.spyOn(canvas, "getBoundingClientRect").mockReturnValue({
      left: 0,
      top: 0,
      width: 800,
      height: 450,
      right: 800,
      bottom: 450,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });
    const read: [number, number][] = [];
    const pixels = (rgb: [number, number, number]) => ({
      getImageData: (x: number, y: number) => {
        read.push([x, y]);
        return {
          data: new Uint8ClampedArray(Array.from({ length: 25 }, () => [...rgb, 255]).flat()),
        };
      },
    });
    const context = vi.spyOn(canvas, "getContext");
    const picker = screen.getByTestId("key-picker");

    // A grey spot is not a backdrop: picking goes on.
    context.mockReturnValue(pixels([120, 120, 120]) as unknown as CanvasRenderingContext2D);
    fireEvent.click(picker, { clientX: 100, clientY: 100 });
    expect(screen.getByTestId("key-picker").textContent).toMatch(/almost grey/);

    context.mockReturnValue(pixels([20, 170, 60]) as unknown as CanvasRenderingContext2D);
    fireEvent.click(screen.getByTestId("key-picker"), { clientX: 400, clientY: 50 });
    await waitFor(() => expect(keyOf(store)?.color).toBe("#14aa3c"));
    // The click at (400, 50) on an 800-wide box is (800, 100) on the 1600-wide canvas.
    expect(read.at(-1)).toEqual([798, 98]);
    expect(store.getState().keyColorPick).toBeNull();
    expect(screen.queryByTestId("key-picker")).toBeNull();
  });

  it("warns when nothing is below the clip, and Escape stops picking", async () => {
    const { store } = await open(false);
    fireEvent.click(within(group()).getByLabelText("Remove the backdrop colour"));
    await waitFor(() => expect(keyOf(store)).toBeDefined());
    expect(within(group()).getByTestId("key-hint").textContent).toMatch(/turns black/);
    fireEvent.click(within(group()).getByRole("button", { name: "Pick from the Preview" }));
    fireEvent.keyDown(window, { key: "Escape" });
    expect(store.getState().keyColorPick).toBeNull();
  });
});
