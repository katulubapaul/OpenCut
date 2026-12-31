// @vitest-environment jsdom
import type { ProjectSnapshotV1, SourceAssetV1 } from "@opencut/contracts";
import { ProjectBuilder } from "@opencut/test-fixtures/builders";
import { MEDIA_FIXTURES } from "@opencut/test-fixtures/media";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createCoreCommandRegistry } from "../commands/core-commands.js";
import {
  ScreenRecordingError,
  type ScreenRecorderAccess,
  type ScreenRecordingOptions,
} from "../recording/screen-recorder.js";
import { activeVariant, createEditorStore } from "../store/editor-store.js";
import { FakeServiceClient, sequentialIds } from "../test-support/fake-service.js";
import { fakePreviewEnvironment } from "../test-support/fake-preview.js";
import { showTool } from "../test-support/inspector.js";
import { App } from "./App.js";

beforeEach(() => {
  localStorage.clear();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

function lesson(aspect: "16:9" | "9:16" | "1:1" = "16:9"): ProjectSnapshotV1 {
  const builder = new ProjectBuilder("record").named("Lesson");
  builder.withTrack("video", { id: "video-1" });
  builder.withTrack("audio", { id: "audio-1", order: 1 });
  // A 6 s title, so the timeline has a length and video-1 is free.
  builder.withTrack("graphic", { id: "titles", order: 2 });
  builder.withClip("titles", null, {
    id: "title",
    timelineStartUs: 0,
    timelineDurationUs: 6_000_000,
    generatedContent: {
      type: "text",
      text: "Lesson",
      style: {
        fontFamily: "sans-serif",
        fontSizePx: 48,
        color: "#ffffff",
        backgroundColor: null,
        align: "center",
      },
    },
  });
  const snapshot = builder.build();
  const variant = snapshot.variants[snapshot.activeVariantId]!;
  snapshot.variants[snapshot.activeVariantId] = { ...variant, aspectRatio: aspect };
  return snapshot;
}

function videoAsset(id: string, name: string, width: number, height: number): SourceAssetV1 {
  const probe = MEDIA_FIXTURES.youtubeImage.expectedProbe;
  return {
    id,
    kind: "video",
    sourceUri: `file:///data/projects/p/recordings/${encodeURIComponent(name)}`,
    fingerprint: id.padEnd(64, "0").slice(0, 64),
    probe: {
      ...probe,
      durationUs: 4_000_000,
      streams: [{ ...probe.streams[0]!, kind: "video", width, height, durationUs: 4_000_000 }],
    },
    proxy: null,
    availability: "available",
  };
}

/** A screen recorder that records until stopped. */
function fakeRecorder(options: { fail?: Error; camera?: boolean; computerSound?: boolean } = {}) {
  const calls = { prepared: [] as ScreenRecordingOptions[], begun: 0, stopped: 0, cancelled: 0 };
  let ended: () => void = () => undefined;
  const access: ScreenRecorderAccess = {
    supported: true,
    prepare(chosen) {
      calls.prepared.push(chosen);
      if (options.fail !== undefined) return Promise.reject(options.fail);
      const camera = chosen.camera && options.camera !== false;
      return Promise.resolve({
        sources: {
          camera,
          microphone: chosen.microphone,
          computerSound: chosen.computerSound && options.computerSound !== false,
        },
        cameraStream: null,
        begin: () => {
          calls.begun += 1;
        },
        stop: () => {
          calls.stopped += 1;
          return Promise.resolve({
            screen: new Blob(["screen"], { type: "video/webm" }),
            camera: camera ? new Blob(["camera"], { type: "video/webm" }) : null,
          });
        },
        cancel: () => {
          calls.cancelled += 1;
        },
        level: () => 0.4,
        onEnded: (listener) => {
          ended = listener;
        },
      });
    },
  };
  return { access, calls, endSharing: () => ended() };
}

async function open(recorder: ScreenRecorderAccess, snapshot = lesson()) {
  const client = new FakeServiceClient(snapshot);
  client.applyEdits = true;
  const result = (asset: SourceAssetV1, name: string) => ({
    revision: snapshot.revision + 1,
    accepted: [{ index: 0, displayName: name, status: "created" as const, asset }],
    rejected: [],
  });
  client.recordingResults = {
    screen: result(
      videoAsset("asset-screen", "Screen recording.webm", 1920, 1080),
      "Screen recording.webm",
    ),
    camera: result(videoAsset("asset-camera", "Camera.webm", 1280, 720), "Camera.webm"),
  };
  const store = createEditorStore({ client, createId: sequentialIds("new") });
  render(
    <App
      store={store}
      registry={createCoreCommandRegistry()}
      isApple={false}
      keyboardTarget={window}
      previewEnvironment={fakePreviewEnvironment().environment}
      screenRecorder={recorder}
    />,
  );
  await act(() => store.openProject(snapshot.projectId));
  await screen.findByRole("heading", { level: 2, name: snapshot.name });
  showTool("Record");
  return { client, store };
}

const panel = () => screen.getByRole("region", { name: "Record" });

/** Clicks Record and lets the countdown run out. */
async function startRecording() {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  fireEvent.click(within(panel()).getByRole("button", { name: /^Record screen at / }));
  await within(panel()).findByTestId("record-countdown");
  expect(within(panel()).getByTestId("record-countdown").textContent).toBe(
    "Recording starts in 3…",
  );
  for (let second = 0; second < 3; second += 1) {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
    });
  }
  await within(panel()).findByRole("button", { name: "Stop and add" });
}

describe("screen recording", () => {
  it("counts down, records, then places the screen and the camera in the corner", async () => {
    const recorder = fakeRecorder();
    const { client, store } = await open(recorder.access);
    act(() => store.setPlayhead(2_000_000));
    await startRecording();
    expect(recorder.calls.prepared).toEqual([
      { camera: true, microphone: true, computerSound: false },
    ]);
    expect(recorder.calls.begun).toBe(1);
    expect(within(panel()).getByTestId("recording-sources").textContent).toBe(
      "Screen, camera, microphone.",
    );
    // Recording started where the playhead was when the countdown ended.
    act(() => store.setPlayhead(5_000_000));
    fireEvent.click(within(panel()).getByRole("button", { name: "Stop and add" }));
    await waitFor(() =>
      expect(within(panel()).getByTestId("record-announcement").textContent).toBe(
        "Screen recording added at 00:02.000. The camera is in the bottom-right corner.",
      ),
    );
    expect(client.callsTo("uploadRecording").map((call) => call.args[2])).toEqual([
      "screen",
      "camera",
    ]);
    const variant = activeVariant(store.getState().project.snapshot)!;
    const clips = variant.tracks.flatMap((track) => track.clips.map((clip) => ({ track, clip })));
    const screenClip = clips.find(({ clip }) => clip.assetId === "asset-screen")!;
    const cameraClip = clips.find(({ clip }) => clip.assetId === "asset-camera")!;
    expect(screenClip.track.id).toBe("video-1");
    expect(screenClip.clip.timelineStartUs).toBe(2_000_000);
    expect(cameraClip.clip.timelineStartUs).toBe(2_000_000);
    // The camera's track is above every other track, and the camera is small and in the corner.
    expect(cameraClip.track.order).toBeGreaterThan(
      Math.max(...variant.tracks.filter((t) => t !== cameraClip.track).map((t) => t.order)),
    );
    expect(cameraClip.clip.transform).toMatchObject({ scale: 0.28 });
    expect(cameraClip.clip.transform!.x).toBeGreaterThan(0.3);
    expect(cameraClip.clip.transform!.y).toBeGreaterThan(0.3);
    expect(store.getState().playheadUs).toBe(2_000_000);
    expect(store.getState().selection.clips).toEqual([
      { trackId: "video-1", clipId: screenClip.clip.id },
    ]);
    // Each placement is undoable.
    expect(
      client
        .callsTo("applyCommand")
        .map((call) => (call.args[1] as { command: { type: string } }).command.type),
    ).toEqual(["add_clip", "add_track", "add_clip", "apply_layout_template"]);
  });

  it("puts the camera in the bottom half of a vertical version", async () => {
    const recorder = fakeRecorder();
    const { store } = await open(recorder.access, lesson("9:16"));
    await startRecording();
    fireEvent.click(within(panel()).getByRole("button", { name: "Stop and add" }));
    await waitFor(() =>
      expect(within(panel()).getByTestId("record-announcement").textContent).toBe(
        "Screen recording added at 00:00.000. The camera is in the bottom half.",
      ),
    );
    const camera = activeVariant(store.getState().project.snapshot)!
      .tracks.flatMap((track) => track.clips)
      .find((clip) => clip.assetId === "asset-camera");
    expect(camera?.transform?.y).toBe(0.25);
  });

  it("records without a camera, keeps the choices, and stops when sharing ends", async () => {
    const recorder = fakeRecorder({ computerSound: false });
    const { client } = await open(recorder.access);
    fireEvent.click(within(panel()).getByLabelText("Camera"));
    fireEvent.click(within(panel()).getByLabelText("Computer sound"));
    await startRecording();
    expect(recorder.calls.prepared.at(-1)).toEqual({
      camera: false,
      microphone: true,
      computerSound: true,
    });
    expect(within(panel()).getByTestId("recording-sources").textContent).toBe(
      "Screen, microphone.",
    );
    // The person clicks the browser's "Stop sharing".
    act(() => recorder.endSharing());
    await waitFor(() =>
      expect(within(panel()).getByTestId("record-announcement").textContent).toBe(
        "Screen recording added at 00:00.000.",
      ),
    );
    expect(client.callsTo("uploadRecording").map((call) => call.args[2])).toEqual(["screen"]);
    expect(JSON.parse(localStorage.getItem("opencut.screenRecording.options") ?? "{}")).toEqual({
      camera: false,
      microphone: true,
      computerSound: true,
    });
  });

  it("discards with Escape, and explains why recording could not start", async () => {
    const recorder = fakeRecorder();
    const { client } = await open(recorder.access);
    await startRecording();
    fireEvent.keyDown(within(panel()).getByRole("button", { name: "Stop and add" }), {
      key: "Escape",
    });
    await within(panel()).findByRole("button", { name: /^Record screen at / });
    expect(recorder.calls.cancelled).toBe(1);
    expect(client.callsTo("uploadRecording")).toEqual([]);
    expect(within(panel()).getByTestId("record-announcement").textContent).toBe(
      "The screen recording was discarded.",
    );
    cleanup();
    vi.useRealTimers();

    const denied = fakeRecorder({
      fail: new ScreenRecordingError(
        "No camera was found. Connect one, or turn it off, then try again.",
      ),
    });
    await open(denied.access);
    fireEvent.click(within(panel()).getByRole("button", { name: /^Record screen at / }));
    expect((await within(panel()).findByRole("alert")).textContent).toBe(
      "No camera was found. Connect one, or turn it off, then try again.",
    );
    cleanup();

    // Closing the screen picker is not an error.
    const closed = fakeRecorder({
      fail: new ScreenRecordingError("Screen recording was cancelled.", true),
    });
    await open(closed.access);
    fireEvent.click(within(panel()).getByRole("button", { name: /^Record screen at / }));
    await waitFor(() =>
      expect(within(panel()).getByTestId("record-announcement").textContent).toBe(
        "Screen recording was cancelled.",
      ),
    );
    expect(within(panel()).queryByRole("alert")).toBeNull();
  });

  it("says when the browser cannot record the screen", async () => {
    await open({ supported: false, prepare: () => Promise.reject(new Error("unused")) });
    expect(within(panel()).getByText(/This browser cannot record the screen/)).toBeTruthy();
  });
});
