// @vitest-environment jsdom
import type { EditCommandV1, MarkerV1, ProjectSnapshotV1 } from "@opencut/contracts";
import { ProjectBuilder } from "@opencut/test-fixtures/builders";
import { MEDIA_FIXTURES } from "@opencut/test-fixtures/media";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createCoreCommandRegistry } from "../commands/core-commands.js";
import { createEditorStore } from "../store/editor-store.js";
import { chapterTime, youtubeChapters } from "../timeline/chapters.js";
import { FakeServiceClient, sequentialIds } from "../test-support/fake-service.js";
import { fakePreviewEnvironment } from "../test-support/fake-preview.js";
import { showTool } from "../test-support/inspector.js";
import { App } from "./App.js";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const S = 1_000_000;

/** A 60 s lecture on Video 1, with `markers`. */
function lesson(markers: MarkerV1[] = []): ProjectSnapshotV1 {
  const builder = new ProjectBuilder("markers-tab").named("Lesson");
  builder.withAsset(MEDIA_FIXTURES.youtubeImage, {
    id: "lecture",
    kind: "video",
    sourceUri: "file:///media/lecture.mp4",
    probe: { ...MEDIA_FIXTURES.youtubeImage.expectedProbe, durationUs: 60 * S },
  });
  builder.withTrack("video", { id: "video-1" });
  builder.withClip("video-1", "lecture", {
    id: "shot",
    timelineStartUs: 0,
    timelineDurationUs: 60 * S,
    sourceStartUs: 0,
    sourceDurationUs: 60 * S,
  });
  const snapshot = builder.build();
  if (markers.length > 0) snapshot.variants[snapshot.activeVariantId]!.markers = markers;
  return snapshot;
}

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
  showTool("Markers");
  return { client, store };
}

const panel = () => screen.getByRole("region", { name: "Markers" });

function markerCommands(client: FakeServiceClient) {
  return client
    .callsTo("applyCommand")
    .map((call) => (call.args[1] as { command: EditCommandV1 }).command)
    .filter((command) => command.type === "set_marker" || command.type === "remove_marker");
}

const marker = (id: string, atUs: number, label: string): MarkerV1 => ({
  id,
  atUs,
  label,
  color: "blue",
});

describe("YouTube chapters", () => {
  it("lists markers as chapter lines and says which YouTube rule is not met", () => {
    expect(chapterTime(0)).toBe("0:00");
    expect(chapterTime(65_400_000)).toBe("1:05");
    expect(chapterTime(3_723 * S)).toBe("1:02:03");
    const good = youtubeChapters(
      [marker("a", 0, "Intro"), marker("b", 20 * S, ""), marker("c", 40 * S, " Quarters ")],
      60 * S,
    );
    expect(good).toEqual({ text: "0:00 Intro\n0:20 Chapter 2\n0:40 Quarters", problems: [] });
    expect(
      youtubeChapters([marker("a", 5 * S, "Late"), marker("b", 8 * S, "Short")], 60 * S).problems,
    ).toEqual([
      "YouTube needs the first chapter at 0:00. Add a marker at the start.",
      "YouTube needs at least 3 chapters.",
      "Each chapter must last at least 10 seconds. Too short: 0:05.",
    ]);
  });
});

describe("Markers tab", () => {
  it("adds a marker at the playhead with M, shows it on the ruler, and jumps between markers", async () => {
    const { client, store } = await open();
    expect(screen.getByTestId("markers-empty")).toBeTruthy();
    act(() => store.setPlayhead(12 * S));
    fireEvent.keyDown(window, { key: "m" });
    await waitFor(() => expect(markerCommands(client)).toHaveLength(1));
    expect(markerCommands(client)[0]).toMatchObject({
      type: "set_marker",
      marker: { atUs: 12 * S, label: "", color: "blue" },
    });
    await screen.findByRole("button", { name: "Marker, 12.000 seconds. Go to marker" });

    act(() => store.setPlayhead(30 * S));
    fireEvent.click(within(panel()).getByRole("button", { name: "Add marker at playhead" }));
    await waitFor(() => expect(markerCommands(client)).toHaveLength(2));

    act(() => store.setPlayhead(0));
    fireEvent.keyDown(window, { key: "M", shiftKey: true });
    expect(store.getState().playheadUs).toBe(12 * S);
    fireEvent.keyDown(window, { key: "M", shiftKey: true });
    expect(store.getState().playheadUs).toBe(30 * S);
    fireEvent.keyDown(window, { key: "M", shiftKey: true, ctrlKey: true });
    expect(store.getState().playheadUs).toBe(12 * S);

    // Clicking a marker on the ruler moves the playhead there too.
    fireEvent.click(screen.getByRole("button", { name: "Marker, 30.000 seconds. Go to marker" }));
    expect(store.getState().playheadUs).toBe(30 * S);
  });

  it("names, recolours, and deletes markers, each as one edit", async () => {
    const { client } = await open(lesson([marker("m1", 0, ""), marker("m2", 20 * S, "Halves")]));
    const list = within(panel()).getByRole("list", { name: "Markers" });
    const name = within(list).getByLabelText("Name of the marker at 00:00.000");
    fireEvent.change(name, { target: { value: "  Introduction " } });
    fireEvent.blur(name);
    await waitFor(() => expect(markerCommands(client)).toHaveLength(1));
    expect(markerCommands(client)[0]).toMatchObject({
      marker: { id: "m1", label: "Introduction", atUs: 0 },
    });

    fireEvent.change(within(list).getByLabelText("Colour of Halves"), { target: { value: "red" } });
    await waitFor(() => expect(markerCommands(client)).toHaveLength(2));
    expect(markerCommands(client)[1]).toMatchObject({ marker: { id: "m2", color: "red" } });

    fireEvent.click(within(list).getByRole("button", { name: "Delete Halves" }));
    await waitFor(() => expect(markerCommands(client)).toHaveLength(3));
    expect(markerCommands(client)[2]).toEqual(
      expect.objectContaining({ type: "remove_marker", markerId: "m2" }),
    );
    await waitFor(() =>
      expect(within(panel()).queryByRole("button", { name: /^Go to Halves/ })).toBeNull(),
    );
  });

  it("copies the markers as YouTube chapters", async () => {
    const writeText = vi.fn(() => Promise.resolve());
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    await open(
      lesson([
        marker("a", 0, "Intro"),
        marker("b", 20 * S, "Halves"),
        marker("c", 40 * S, "Quarters"),
      ]),
    );
    expect(within(panel()).getByText("YouTube will show these as chapters.")).toBeTruthy();
    fireEvent.click(within(panel()).getByRole("button", { name: "Copy chapters" }));
    await waitFor(() =>
      expect(writeText).toHaveBeenCalledWith("0:00 Intro\n0:20 Halves\n0:40 Quarters"),
    );
    expect(within(panel()).getByRole("status").textContent).toContain("Chapters copied");
  });
});
