// @vitest-environment jsdom
import type { MediaJobV1, ProjectSnapshotV1 } from "@opencut/contracts";
import { CONTRACT_SCHEMA_VERSION } from "@opencut/contracts";
import { ProjectBuilder } from "@opencut/test-fixtures/builders";
import { MEDIA_FIXTURES } from "@opencut/test-fixtures/media";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { WaveformPeaks } from "../api/responses.js";
import { createCoreCommandRegistry } from "../commands/core-commands.js";
import { createEditorStore } from "../store/editor-store.js";
import { fakePreviewEnvironment } from "../test-support/fake-preview.js";
import { FakeServiceClient, sequentialIds } from "../test-support/fake-service.js";
import { App } from "./App.js";
import { peakRange } from "./ClipVisuals.js";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

/** One pixel per 100 ms at 1 kHz: pixel n spans n*100 ms to (n+1)*100 ms. */
const PEAKS: WaveformPeaks = {
  version: 2,
  channels: 1,
  sample_rate: 1_000,
  samples_per_pixel: 100,
  bits: 16,
  length: 4,
  data: [-100, 100, -32_768, 16_000, 0, 0, -8_000, 32_767],
};

describe("peakRange", () => {
  it("takes the extremes of the pixels a time span covers, as fractions of full scale", () => {
    expect(peakRange(PEAKS, 0, 100_000)).toEqual({ min: -100 / 32_768, max: 100 / 32_767 });
    expect(peakRange(PEAKS, 100_000, 300_000)).toEqual({ min: -1, max: 16_000 / 32_767 });
    expect(peakRange(PEAKS, 250_000, 400_000)).toEqual({ min: -8_000 / 32_768, max: 1 });
    // A span shorter than one pixel still reads that pixel.
    expect(peakRange(PEAKS, 310_000, 320_000)).toEqual({ min: -8_000 / 32_768, max: 1 });
    // Past the end of the peaks there is nothing to draw.
    expect(peakRange(PEAKS, 500_000, 600_000)).toBeNull();
  });
});

function job(assetId: string, operation: MediaJobV1["operation"]): MediaJobV1 {
  return {
    schemaVersion: CONTRACT_SCHEMA_VERSION,
    kind: "media",
    id: `job-${operation}-${assetId}`,
    projectId: "p",
    assetId,
    operation,
    status: "completed",
    progress: {
      percent: 100,
      phase: "done",
      processedDurationUs: null,
      estimatedCompletionAt: null,
    },
    attempt: 1,
    maxAttempts: 3,
    errorCode: null,
    errorMessage: null,
    output: null,
    createdAt: "2025-01-01T00:00:00.000Z",
    updatedAt: "2025-01-01T00:00:01.000Z",
    nextAttemptAt: null,
  };
}

function snapshot(): ProjectSnapshotV1 {
  const builder = new ProjectBuilder("visuals").named("Visuals");
  builder.withAsset(MEDIA_FIXTURES.youtubeImage, { id: "slides" });
  builder.withAsset(MEDIA_FIXTURES.spokenAudio, { id: "voice" });
  builder.withTrack("video", { id: "v1" });
  builder.withTrack("audio", { id: "a1" });
  builder.withClip("v1", "slides", {
    id: "picture",
    timelineStartUs: 0,
    timelineDurationUs: 1_000_000,
  });
  builder.withClip("a1", "voice", {
    id: "speech",
    timelineStartUs: 0,
    timelineDurationUs: 200_000,
    sourceStartUs: 0,
    sourceDurationUs: 200_000,
  });
  return builder.build();
}

async function open(configure: (client: FakeServiceClient, project: ProjectSnapshotV1) => void) {
  const project = snapshot();
  const client = new FakeServiceClient(project);
  configure(client, project);
  const store = createEditorStore({ client, createId: sequentialIds("v") });
  render(
    <App
      store={store}
      registry={createCoreCommandRegistry()}
      isApple={false}
      keyboardTarget={window}
      previewEnvironment={fakePreviewEnvironment().environment}
    />,
  );
  await act(() => store.openProject(project.projectId));
  await screen.findByRole("heading", { level: 2, name: project.name });
  return { client, store };
}

describe("clip pictures on the timeline", () => {
  it("draws the waveform of an audio clip and a thumbnail strip behind a video clip", async () => {
    const drawn: number[] = [];
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(
      () =>
        ({
          clearRect: () => undefined,
          fillRect: (x: number) => drawn.push(x),
          fillStyle: "",
        }) as unknown as CanvasRenderingContext2D,
    );
    const { client } = await open((fake, project) => {
      fake.mediaJobs = [
        { ...job("voice", "waveform"), projectId: project.projectId },
        { ...job("slides", "thumbnail"), projectId: project.projectId },
      ];
      fake.waveforms.set("voice", PEAKS);
      fake.thumbnails.add("slides");
    });

    const waveform = await screen.findByTestId("waveform-speech");
    expect(waveform.getAttribute("aria-hidden")).toBe("true");
    await waitFor(() => expect(drawn.length).toBeGreaterThan(0));
    const strip = await screen.findByTestId("filmstrip-picture");
    expect(strip.style.backgroundImage).toContain("/api/media/thumbnail-slides");
    // The clips keep their names for assistive technology.
    expect(screen.getByRole("button", { name: /^spoken-audio\.wav, audio clip/ })).toBeTruthy();
    // Each waveform is fetched once, even though the clip re-renders.
    expect(client.callsTo("getWaveform")).toHaveLength(1);
  });

  it("shows plain clips while waveforms and thumbnails are not ready", async () => {
    const { client } = await open(() => undefined);
    expect(screen.queryByTestId("waveform-speech")).toBeNull();
    expect(screen.queryByTestId("filmstrip-picture")).toBeNull();
    expect(client.callsTo("getWaveform")).toEqual([]);
    expect(client.callsTo("getThumbnailUrl")).toEqual([]);
  });

  it("zooms with Ctrl and the mouse wheel", async () => {
    await open(() => undefined);
    const summary = () => screen.getByTestId("timeline-summary").textContent ?? "";
    expect(summary()).toContain("Zoom 80 pixels");
    const scroller = document.querySelector(".timeline-scroll") as HTMLElement;
    fireEvent.wheel(scroller, { deltaY: -100, ctrlKey: true });
    expect(summary()).toContain("Zoom 160 pixels");
    fireEvent.wheel(scroller, { deltaY: 100, ctrlKey: true });
    fireEvent.wheel(scroller, { deltaY: 100, ctrlKey: true });
    expect(summary()).toContain("Zoom 40 pixels");
    // Without Ctrl the wheel scrolls as usual.
    fireEvent.wheel(scroller, { deltaY: 100 });
    expect(summary()).toContain("Zoom 40 pixels");
  });
});
