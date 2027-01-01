// @vitest-environment jsdom
import type { FileEntryV1, ProjectSnapshotV1, SourceAssetV1 } from "@opencut/contracts";
import { ProjectBuilder } from "@opencut/test-fixtures/builders";
import { MEDIA_FIXTURES } from "@opencut/test-fixtures/media";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import { createCoreCommandRegistry } from "../commands/core-commands.js";
import { ServiceError } from "../api/errors.js";
import { activeVariant, createEditorStore } from "../store/editor-store.js";
import { fakePreviewEnvironment } from "../test-support/fake-preview.js";
import { FakeServiceClient, sequentialIds } from "../test-support/fake-service.js";
import { App } from "./App.js";
import { slideSeconds, splitSlidePaths } from "./MediaBin.js";

afterEach(() => {
  cleanup();
});

const FOLDER = "C:\\Users\\Admin\\Lessons";

function slide(number: number): SourceAssetV1 {
  return {
    id: `slide-${String(number)}`,
    kind: "image",
    sourceUri: `file:///data/projects/p/slides/Fractions%20ab12/Slide%20${String(number)}.png`,
    fingerprint: String(number).repeat(64),
    probe: {
      format: "png_pipe",
      durationUs: 5_000_000,
      sizeBytes: 1,
      streams: [
        {
          ...MEDIA_FIXTURES.youtubeImage.expectedProbe.streams[0]!,
          codec: "png",
          width: 1920,
          height: 1080,
        },
      ],
    },
    proxy: null,
    availability: "available",
  };
}

/** A 4 s lesson video at the start of the timeline. */
function lesson(): ProjectSnapshotV1 {
  const builder = new ProjectBuilder("slides").named("Lesson");
  builder.withAsset(MEDIA_FIXTURES.youtubeImage, {
    id: "lecture",
    kind: "video",
    probe: { ...MEDIA_FIXTURES.youtubeImage.expectedProbe, durationUs: 4_000_000 },
  });
  builder.withTrack("video", { id: "video-1" });
  builder.withClip("video-1", "lecture", {
    id: "a",
    timelineStartUs: 0,
    timelineDurationUs: 4_000_000,
    sourceStartUs: 0,
    sourceDurationUs: 4_000_000,
  });
  return builder.build();
}

function file(name: string, media: FileEntryV1["media"]): FileEntryV1 {
  return {
    name,
    path: `${FOLDER}\\${name}`,
    kind: "file",
    sizeBytes: 1024,
    modifiedAt: null,
    media,
  };
}

async function open() {
  const snapshot = lesson();
  const client = new FakeServiceClient(snapshot);
  client.applyEdits = true;
  client.slideAssets = [slide(1), slide(2), slide(3)];
  client.importResult = { revision: 1, accepted: [], rejected: [] };
  client.folders = new Map([
    [
      "",
      {
        path: FOLDER,
        parent: null,
        truncated: false,
        entries: [file("Fractions.pdf", "slides"), file("intro.mp4", "video")],
      },
    ],
  ]);
  const store = createEditorStore({ client, createId: sequentialIds("s") });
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

const slideClips = (store: ReturnType<typeof createEditorStore>) =>
  activeVariant(store.getState().project.snapshot)!
    .tracks.flatMap((track) => track.clips.map((clip) => ({ track: track.id, clip })))
    .filter(({ clip }) => clip.assetId?.startsWith("slide-") === true);

describe("importing slides from a PDF", () => {
  it("imports a chosen PDF as slides at the playhead, on a track above the lesson", async () => {
    const { client, store } = await open();
    act(() => store.setPlayhead(2_000_000));
    fireEvent.change(screen.getByLabelText("Seconds per slide"), { target: { value: "3" } });
    fireEvent.click(screen.getByRole("button", { name: "Browse for media…" }));
    const dialog = screen.getByRole("dialog", { name: "Choose media files" });
    fireEvent.click(await within(dialog).findByRole("checkbox", { name: /Fractions\.pdf/ }));
    fireEvent.click(within(dialog).getByRole("checkbox", { name: /intro\.mp4/ }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Import 2 files" }));

    await waitFor(() => expect(slideClips(store)).toHaveLength(3));
    // The video is imported as it is; the PDF becomes slides.
    expect(client.callsTo("importAssets")[0]?.args[1]).toMatchObject({
      sourceUris: [`${FOLDER}\\intro.mp4`],
    });
    expect(client.callsTo("importSlides")[0]?.args[1]).toBe(`${FOLDER}\\Fractions.pdf`);

    const placed = slideClips(store);
    // The lesson is under the playhead, so the slides go on a new video track above it.
    expect(new Set(placed.map((item) => item.track)).size).toBe(1);
    expect(placed[0]!.track).not.toBe("video-1");
    const track = activeVariant(store.getState().project.snapshot)!.tracks.find(
      (item) => item.id === placed[0]!.track,
    );
    expect(track).toMatchObject({ kind: "video", order: 1 });
    expect(
      placed.map(({ clip }) => [clip.assetId, clip.timelineStartUs, clip.timelineDurationUs]),
    ).toEqual([
      ["slide-1", 2_000_000, 3_000_000],
      ["slide-2", 5_000_000, 3_000_000],
      ["slide-3", 8_000_000, 3_000_000],
    ]);
    expect(store.getState().selection.clips).toHaveLength(3);
    expect(store.getState().editAnnouncement).toBe("Added 3 slides to the timeline.");
  });

  it("imports a pasted PDF path, and explains a PDF that cannot be read", async () => {
    const { client, store } = await open();
    act(() => store.setPlayhead(4_000_000));
    fireEvent.change(screen.getByLabelText("Files to import"), {
      target: { value: `"${FOLDER}\\Fractions.PDF"` },
    });
    fireEvent.click(screen.getByRole("button", { name: "Import" }));
    await waitFor(() => expect(slideClips(store)).toHaveLength(3));
    // After the lesson, the lesson's own track is free.
    expect(slideClips(store).map((item) => [item.track, item.clip.timelineStartUs])).toEqual([
      ["video-1", 4_000_000],
      ["video-1", 9_000_000],
      ["video-1", 14_000_000],
    ]);
    expect((screen.getByLabelText("Files to import") as HTMLTextAreaElement).value).toBe("");
    expect(client.callsTo("importAssets")).toHaveLength(0);

    client.slideAssets = null;
    client.importSlidesError = new ServiceError(
      {
        code: "SLIDES_UNREADABLE",
        message: "The PDF is protected by a password. Export it again without one.",
        details: null,
        currentRevision: null,
      },
      422,
    );
    fireEvent.change(screen.getByLabelText("Files to import"), {
      target: { value: `${FOLDER}\\Locked.pdf` },
    });
    fireEvent.click(screen.getByRole("button", { name: "Import" }));
    expect((await screen.findByRole("alert")).textContent).toBe(
      "The slides from Locked.pdf were not imported. The PDF is protected by a password. Export it again without one.",
    );
    // The path stays, so it can be fixed and tried again.
    expect((screen.getByLabelText("Files to import") as HTMLTextAreaElement).value).toBe(
      `${FOLDER}\\Locked.pdf`,
    );
  });
});

describe("slide helpers", () => {
  it("separates PDFs from other files", () => {
    expect(splitSlidePaths(["/a/deck.pdf", "/a/clip.mp4", "file:///a/B.PDF"])).toEqual({
      slides: ["/a/deck.pdf", "file:///a/B.PDF"],
      media: ["/a/clip.mp4"],
    });
  });

  it("reads the seconds per slide, within 0.5 s and 10 minutes", () => {
    expect(slideSeconds("3")).toBe(3);
    expect(slideSeconds("")).toBe(5);
    expect(slideSeconds("abc")).toBe(5);
    expect(slideSeconds("0.1")).toBe(0.5);
    expect(slideSeconds("9999")).toBe(600);
  });
});
