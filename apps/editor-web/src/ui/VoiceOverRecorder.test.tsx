// @vitest-environment jsdom
import type { EditCommandV1, ProjectSnapshotV1, SourceAssetV1 } from "@opencut/contracts";
import { ProjectBuilder } from "@opencut/test-fixtures/builders";
import { MEDIA_FIXTURES } from "@opencut/test-fixtures/media";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { MicrophoneError, type MicrophoneAccess } from "../audio/microphone.js";
import { createCoreCommandRegistry } from "../commands/core-commands.js";
import { createEditorStore } from "../store/editor-store.js";
import { FakeServiceClient, sequentialIds } from "../test-support/fake-service.js";
import { fakePreviewEnvironment } from "../test-support/fake-preview.js";
import { showTool } from "../test-support/inspector.js";
import { App } from "./App.js";

beforeEach(() => {
  localStorage.clear();
});

afterEach(() => {
  cleanup();
});

/** A 6 s lecture on Video 1 and an empty Audio 1. */
function lesson(): ProjectSnapshotV1 {
  const builder = new ProjectBuilder("voice-over").named("Lesson");
  builder.withAsset(MEDIA_FIXTURES.youtubeImage, {
    id: "lecture",
    kind: "video",
    sourceUri: "file:///media/lecture.mp4",
    probe: { ...MEDIA_FIXTURES.youtubeImage.expectedProbe, durationUs: 6_000_000 },
  });
  builder.withTrack("video", { id: "video-1" });
  builder.withTrack("audio", { id: "audio-1", order: 1 });
  builder.withClip("video-1", "lecture", {
    id: "shot",
    timelineStartUs: 0,
    timelineDurationUs: 6_000_000,
    sourceStartUs: 0,
    sourceDurationUs: 6_000_000,
  });
  return builder.build();
}

const RECORDED: SourceAssetV1 = {
  id: "asset-recording",
  kind: "audio",
  sourceUri: "file:///data/projects/p/recordings/Voice-over%202025-01-01%2010.00.00%20abcd.webm",
  fingerprint: "f".repeat(64),
  probe: { ...MEDIA_FIXTURES.spokenAudio.expectedProbe, durationUs: 2_000_000 },
  proxy: null,
  availability: "available",
};

/** A microphone that records until stopped; `fail` makes starting fail. */
function fakeMicrophone(fail: Error | null = null) {
  const calls = { started: 0, stopped: 0, cancelled: 0 };
  const access: MicrophoneAccess = {
    supported: true,
    start() {
      calls.started += 1;
      if (fail !== null) return Promise.reject(fail);
      return Promise.resolve({
        level: () => 0.5,
        cancel: () => {
          calls.cancelled += 1;
        },
        stop: () => {
          calls.stopped += 1;
          return Promise.resolve(new Blob(["sound"], { type: "audio/webm" }));
        },
      });
    },
  };
  return { access, calls };
}

async function open(microphone: MicrophoneAccess) {
  const snapshot = lesson();
  const client = new FakeServiceClient(snapshot);
  client.applyEdits = true;
  client.recordingResult = {
    revision: snapshot.revision + 1,
    accepted: [
      {
        index: 0,
        displayName: "Voice-over 2025-01-01 10.00.00 abcd.webm",
        status: "created",
        asset: RECORDED,
      },
    ],
    rejected: [],
  };
  const store = createEditorStore({ client, createId: sequentialIds("new") });
  render(
    <App
      store={store}
      registry={createCoreCommandRegistry()}
      isApple={false}
      keyboardTarget={window}
      previewEnvironment={fakePreviewEnvironment().environment}
      microphone={microphone}
    />,
  );
  await act(() => store.openProject(snapshot.projectId));
  await screen.findByRole("heading", { level: 2, name: snapshot.name });
  showTool("Audio");
  return { client, store };
}

const panel = () => screen.getByRole("region", { name: "Audio" });
/** The Voice-over section; the Audio tab has other status messages too. */
const recorder = () => within(panel()).getByRole("group", { name: "Voice-over" });

describe("voice-over recorder", () => {
  it("records at the playhead while the timeline plays, then places the recording there", async () => {
    const microphone = fakeMicrophone();
    const { client, store } = await open(microphone.access);
    act(() => store.setPlayhead(1_500_000));

    fireEvent.click(within(panel()).getByRole("button", { name: /^Record at / }));
    const stop = await within(panel()).findByRole("button", { name: "Stop and add" });
    expect(document.activeElement).toBe(stop);
    expect(store.getState().preview.status).toBe("playing");
    expect(panel().querySelector(".voice-over-status")?.textContent).toContain("from 00:01.500");
    expect(within(recorder()).getByRole("status").textContent).toBe("Recording from 00:01.500.");

    fireEvent.click(stop);
    await waitFor(() =>
      expect(within(recorder()).getByRole("status").textContent).toBe(
        "Voice-over added at 00:01.500.",
      ),
    );
    expect(store.getState().preview.status).toBe("paused");
    expect(client.callsTo("uploadRecording")[0]?.args[1]).toBeInstanceOf(Blob);
    const commands = client
      .callsTo("applyCommand")
      .map((call) => (call.args[1] as { command: EditCommandV1 }).command);
    expect(commands).toEqual([
      expect.objectContaining({
        type: "add_clip",
        trackId: "audio-1",
        clip: expect.objectContaining({
          assetId: "asset-recording",
          timelineStartUs: 1_500_000,
          gain: 1,
        }),
      }),
    ]);
    // Selected, so its volume and fades can be set straight away, with the playhead back
    // where recording started.
    expect(store.getState().selection.clips).toEqual([
      { trackId: "audio-1", clipId: expect.any(String) },
    ]);
    expect(store.getState().playheadUs).toBe(1_500_000);
    expect(document.activeElement).toBe(
      within(panel()).getByRole("button", { name: /^Record at / }),
    );
  });

  it("can record without playing the timeline, and remembers the choice", async () => {
    const { store } = await open(fakeMicrophone().access);
    fireEvent.click(within(panel()).getByLabelText("Play the timeline while recording"));
    fireEvent.click(within(panel()).getByRole("button", { name: /^Record at / }));
    await within(panel()).findByRole("button", { name: "Stop and add" });
    expect(store.getState().preview.status).not.toBe("playing");
    expect(localStorage.getItem("opencut.voiceOver.playTimeline")).toBe("false");
  });

  it("discards a recording with Escape, saving nothing", async () => {
    const microphone = fakeMicrophone();
    const { client, store } = await open(microphone.access);
    act(() => store.setPlayhead(2_000_000));
    fireEvent.click(within(panel()).getByRole("button", { name: /^Record at / }));
    const stop = await within(panel()).findByRole("button", { name: "Stop and add" });
    fireEvent.keyDown(stop, { key: "Escape" });

    await within(panel()).findByRole("button", { name: /^Record at / });
    expect(microphone.calls.cancelled).toBe(1);
    expect(client.callsTo("uploadRecording")).toHaveLength(0);
    expect(within(recorder()).getByRole("status").textContent).toBe("The recording was discarded.");
    expect(store.getState().playheadUs).toBe(2_000_000);
  });

  it("explains why the microphone could not start", async () => {
    const { client } = await open(
      fakeMicrophone(new MicrophoneError("OpenCut is not allowed to use the microphone.")).access,
    );
    fireEvent.click(within(panel()).getByRole("button", { name: /^Record at / }));
    expect((await within(panel()).findByRole("alert")).textContent).toBe(
      "OpenCut is not allowed to use the microphone.",
    );
    expect(client.callsTo("uploadRecording")).toHaveLength(0);
  });

  it("says when the recording could not be saved", async () => {
    const microphone = fakeMicrophone();
    const { client } = await open(microphone.access);
    client.recordingResult = null;
    fireEvent.click(within(panel()).getByRole("button", { name: /^Record at / }));
    fireEvent.click(await within(panel()).findByRole("button", { name: "Stop and add" }));
    expect((await within(panel()).findByRole("alert")).textContent).toMatch(
      /^The recording was not saved\./,
    );
    expect(client.callsTo("applyCommand")).toHaveLength(0);
  });

  it("says when the browser cannot record", async () => {
    await open({ supported: false, start: () => Promise.reject(new Error("unused")) });
    expect(within(panel()).getByText(/This browser cannot record sound/)).toBeTruthy();
    expect(within(panel()).queryByRole("button", { name: /^Record at / })).toBeNull();
  });
});
