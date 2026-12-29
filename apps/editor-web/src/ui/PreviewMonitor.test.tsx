// @vitest-environment jsdom
import type { ClipV1, ProjectSnapshotV1 } from "@opencut/contracts";
import { ProjectBuilder } from "@opencut/test-fixtures/builders";
import { MEDIA_FIXTURES } from "@opencut/test-fixtures/media";
import { BASE_TEXT_STYLE } from "@opencut/timeline-core";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import { createCoreCommandRegistry } from "../commands/core-commands.js";
import { createEditorStore } from "../store/editor-store.js";
import { FakeServiceClient, sequentialIds } from "../test-support/fake-service.js";
import { fakePreviewEnvironment } from "../test-support/fake-preview.js";
import { App } from "./App.js";

afterEach(() => {
  cleanup();
});

/** A 3 s lecture clip from source 1 s, and a caption "Halves" from 1 s to 2 s. */
function lessonSnapshot(): ProjectSnapshotV1 {
  const builder = new ProjectBuilder("preview-monitor").named("Halves");
  builder.withAsset(MEDIA_FIXTURES.youtubeImage, {
    id: "lecture",
    kind: "video",
    sourceUri: "file:///media/lecture.mp4",
    probe: { ...MEDIA_FIXTURES.youtubeImage.expectedProbe, durationUs: 10_000_000 },
  });
  builder.withTrack("video", { id: "video-1" });
  builder.withTrack("caption", { id: "caption-1" });
  builder.withClip("video-1", "lecture", {
    id: "clip-a",
    timelineStartUs: 0,
    timelineDurationUs: 3_000_000,
    sourceStartUs: 1_000_000,
    sourceDurationUs: 3_000_000,
    gain: 1,
  });
  builder.withClip("caption-1", null, {
    id: "cap",
    timelineStartUs: 1_000_000,
    timelineDurationUs: 1_000_000,
    sourceStartUs: 0,
    sourceDurationUs: 1_000_000,
    generatedContent: {
      type: "caption",
      text: "Halves",
      style: {
        fontFamily: "sans-serif",
        fontSizePx: 40,
        color: "#fff",
        backgroundColor: null,
        align: "center",
      },
    },
  });
  return builder.build();
}

async function openPreview(snapshot = lessonSnapshot(), fontRequests: string[][] = []) {
  const client = new FakeServiceClient(snapshot);
  client.applyEdits = true;
  const store = createEditorStore({ client, createId: sequentialIds("p") });
  const fake = fakePreviewEnvironment();
  const environment = {
    ...fake.environment,
    loadFonts: (files?: readonly string[]) => {
      fontRequests.push([...(files ?? ["(all)"])]);
      return Promise.resolve();
    },
  };
  render(
    <App
      store={store}
      registry={createCoreCommandRegistry()}
      isApple={false}
      keyboardTarget={window}
      previewEnvironment={environment}
    />,
  );
  await act(() => store.openProject(snapshot.projectId));
  await screen.findByRole("heading", { level: 2, name: snapshot.name });
  return { client, store, fake };
}

const flush = () => act(() => new Promise((resolve) => setTimeout(resolve, 0)));

describe("PreviewMonitor", () => {
  it("draws the frame at the playhead through a signed media link", async () => {
    const { client, fake } = await openPreview();
    act(() => fake.tick());
    await flush();
    expect(client.callsTo("getMediaUrl")[0]?.args[1]).toBe("lecture");
    expect(fake.decodes).toEqual(["/api/media/source-lecture-1@999990"]);
    // The decoded frame arrives and the paused preview redraws.
    act(() => fake.tick());
    expect(fake.drawn.filter((call) => call.op === "image").map((call) => call.value)).toEqual([
      "lecture@999990",
    ]);
    expect(screen.getByRole("img", { name: "Preview of Halves at 00:00.000" })).toBeTruthy();
  });

  it("plays from the playhead, moves the playhead with the clock, and shows captions in time", async () => {
    const { store, fake } = await openPreview();
    act(() => store.setPlayhead(900_000));
    act(() => fake.tick());

    const play = screen.getByRole("button", { name: "Play" });
    expect(play.getAttribute("aria-pressed")).toBe("false");
    fireEvent.keyDown(window, { key: "k" });
    await flush();
    expect(fake.preparedClock()).toBe(1);
    expect(play.getAttribute("aria-pressed")).toBe("true");

    act(() => fake.tick(0));
    expect(fake.syncs.at(-1)).toEqual({ timeUs: 900_000, playing: true });
    act(() => fake.tick(150_000));
    expect(store.getState().playheadUs).toBe(1_050_000);
    expect(fake.drawn.filter((call) => call.op === "text").map((call) => call.value)).toEqual([
      "Halves",
    ]);
    expect(screen.getByTestId("preview-position").textContent).toBe(
      "16:9 canvas, playhead 00:01.050 of 00:03.000, playing",
    );

    fireEvent.keyDown(window, { key: "k" });
    expect(store.getState().preview.status).toBe("paused");
    act(() => fake.tick(500_000));
    expect(store.getState().playheadUs).toBe(1_050_000);
    expect(fake.syncs.at(-1)?.playing).toBe(false);
  });

  it("seeks when the playhead is moved and stops at the end", async () => {
    const { store, fake } = await openPreview();
    act(() => store.setPlayhead(2_900_000));
    act(() => store.setPreviewStatus("playing"));
    await flush();
    act(() => fake.tick(0));
    act(() => fake.tick(200_000));
    expect(store.getState().preview.status).toBe("ended");
    expect(store.getState().playheadUs).toBe(3_000_000);
    expect(screen.getByRole("button", { name: "Play" }).getAttribute("aria-pressed")).toBe("false");
    expect(fake.frames).toEqual([]);
  });

  it("changes Preview quality without changing the project", async () => {
    const { store, fake, client } = await openPreview();
    const canvas = screen.getByRole("img") as HTMLCanvasElement;
    act(() => fake.tick());
    expect([canvas.width, canvas.height]).toEqual([1920, 1080]);

    fireEvent.change(screen.getByLabelText("Preview quality"), { target: { value: "quarter" } });
    act(() => fake.tick());
    expect([canvas.width, canvas.height]).toEqual([480, 270]);
    expect(store.getState().project.snapshot?.settings.previewQuality).toBe("full");
    expect(client.callsTo("applyCommand")).toEqual([]);
  });

  it("offers a lower quality when playback drops frames", async () => {
    const { store } = await openPreview();
    act(() =>
      store.reportPreviewStats({
        presentedFrames: 60,
        droppedFrames: 20,
        suggestedQuality: "half",
      }),
    );
    expect(screen.getByTestId("preview-performance").textContent).toBe(
      "Playback is dropping frames (20 of 60).",
    );
    fireEvent.click(screen.getByRole("button", { name: "Switch Preview to half quality" }));
    expect(store.getState().preview).toMatchObject({ quality: "half", suggestedQuality: null });
  });

  it("says when a Transition is shown as a dissolve", async () => {
    const snapshot = lessonSnapshot();
    const variant = snapshot.variants[snapshot.activeVariantId];
    if (variant === undefined) throw new Error("No variant");
    snapshot.variants[snapshot.activeVariantId] = {
      ...variant,
      tracks: variant.tracks.map((track) =>
        track.id === "video-1"
          ? {
              ...track,
              transitions: [
                {
                  id: "out",
                  kind: "wipe_left",
                  fromClipId: "clip-a",
                  toClipId: null,
                  durationUs: 1_000_000,
                  easing: "linear",
                  audioCrossfade: true,
                },
              ],
            }
          : track,
      ),
    };
    // The fake environment has no WebGL, so the wipe falls back to a dissolve.
    const { store, fake } = await openPreview(snapshot);
    const note = () => screen.getByTestId("preview-simplified").textContent;
    act(() => store.setPlayhead(2_500_000));
    act(() => fake.tick());
    expect(note()).toBe(
      "Simplified Preview: this transition is shown as a dissolve. The export is not affected.",
    );
    act(() => store.setPlayhead(1_500_000));
    act(() => fake.tick());
    expect(note()).toBe("");
  });

  it("redraws after an edit", async () => {
    const { store, fake } = await openPreview();
    act(() => store.setPlayhead(1_500_000));
    act(() => fake.tick());
    const snapshot = store.getState().project.snapshot;
    if (snapshot === null) throw new Error("No project");
    await act(() =>
      store.dispatchCommand({
        type: "update_caption",
        variantId: snapshot.activeVariantId,
        trackId: "caption-1",
        clipId: "cap",
        text: "Quarters",
        range: { startUs: 1_000_000, endUs: 2_000_000 },
        style: {
          fontFamily: "sans-serif",
          fontSizePx: 40,
          color: "#fff",
          backgroundColor: null,
          align: "center",
        },
      }),
    );
    act(() => fake.tick());
    await waitFor(() =>
      expect(
        fake.drawn
          .filter((call) => call.op === "text")
          .map((call) => call.value)
          .at(-1),
      ).toBe("Quarters"),
    );
  });

  it("fetches only the fonts the text uses, each once, when it is first needed", async () => {
    // Captions draw with the browser's fonts, so no Bundled Font is fetched for them.
    const none: string[][] = [];
    await openPreview(lessonSnapshot(), none);
    await flush();
    expect(none).toEqual([]);
    cleanup();

    const builder = new ProjectBuilder("preview-fonts").named("Titles");
    builder.withTrack("graphic", { id: "g" });
    for (const id of ["title", "subtitle"]) {
      builder.withClip("g", null, {
        id,
        timelineStartUs: id === "title" ? 0 : 1_000_000,
        timelineDurationUs: 1_000_000,
        generatedContent: {
          type: "text",
          text: "Halves",
          style: {
            fontFamily: "sans-serif",
            fontSizePx: 40,
            color: "#fff",
            backgroundColor: null,
            align: "center",
          },
          textStyle: { ...BASE_TEXT_STYLE, fontId: "lora", italic: true },
        },
      } as Partial<ClipV1>);
    }
    const requests: string[][] = [];
    const { store } = await openPreview(builder.build(), requests);
    await waitFor(() => expect(requests).toEqual([["Lora-Italic.ttf"]]));

    // Later edits that use the same font do not fetch it again.
    act(() => store.setPlayhead(1_500_000));
    await act(() => store.resync("revision_gap"));
    await flush();
    expect(requests).toEqual([["Lora-Italic.ttf"]]);
  });
});
