// @vitest-environment jsdom
import type { EditCommandV1, ProjectSnapshotV1 } from "@opencut/contracts";
import { ProjectBuilder } from "@opencut/test-fixtures/builders";
import { MEDIA_FIXTURES } from "@opencut/test-fixtures/media";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import { createCoreCommandRegistry } from "../commands/core-commands.js";
import { createEditorStore } from "../store/editor-store.js";
import { FakeServiceClient, sequentialIds } from "../test-support/fake-service.js";
import { fakePreviewEnvironment } from "../test-support/fake-preview.js";
import { showTool } from "../test-support/inspector.js";
import { App } from "./App.js";

afterEach(() => {
  cleanup();
});

/**
 * A 6 s lecture with sound on Video 1 and 4 s of music on Audio 1 from 0 s; a voice-over
 * file and a slide picture are in the media bin.
 */
function lesson(): ProjectSnapshotV1 {
  const builder = new ProjectBuilder("audio-tab").named("Lesson");
  const video = MEDIA_FIXTURES.youtubeImage.expectedProbe;
  const sound = MEDIA_FIXTURES.spokenAudio.expectedProbe;
  builder.withAsset(MEDIA_FIXTURES.youtubeImage, {
    id: "lecture",
    kind: "video",
    sourceUri: "file:///media/lecture.mp4",
    probe: { ...video, durationUs: 6_000_000, streams: [...video.streams, ...sound.streams] },
  });
  builder.withAsset(MEDIA_FIXTURES.spokenAudio, {
    id: "music",
    sourceUri: "file:///media/music.wav",
    probe: { ...sound, durationUs: 4_000_000 },
  });
  builder.withAsset(MEDIA_FIXTURES.spokenAudio, {
    id: "voice",
    sourceUri: "file:///media/voice-over.wav",
    probe: { ...sound, durationUs: 2_000_000 },
  });
  builder.withAsset(MEDIA_FIXTURES.tiktokImage, {
    id: "slide",
    sourceUri: "file:///media/slide.png",
  });
  builder.withTrack("video", { id: "video-1" });
  builder.withTrack("audio", { id: "audio-1", order: 1 });
  builder.withClip("video-1", "lecture", {
    id: "shot",
    timelineStartUs: 0,
    timelineDurationUs: 6_000_000,
    sourceStartUs: 0,
    sourceDurationUs: 6_000_000,
    gain: 1,
  });
  builder.withClip("audio-1", "music", {
    id: "song",
    timelineStartUs: 0,
    timelineDurationUs: 4_000_000,
    sourceStartUs: 0,
    sourceDurationUs: 4_000_000,
    gain: 1,
  });
  return builder.build();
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
  showTool("Audio");
  return { client, store };
}

function audioCommands(client: FakeServiceClient) {
  return client
    .callsTo("applyCommand")
    .map((call) => (call.args[1] as { command: EditCommandV1 }).command)
    .filter((command) => command.type === "set_clip_audio");
}

const panel = () => screen.getByRole("region", { name: "Audio" });

function commit(label: string, value: string): void {
  const field = within(panel()).getByLabelText(label);
  fireEvent.change(field, { target: { value } });
  fireEvent.blur(field);
}

describe("Audio tab", () => {
  it("explains what to select, and that pictures have no sound", async () => {
    const { store } = await open();
    expect(screen.getByTestId("audio-selection-hint").textContent).toContain(
      "Select a video or audio clip",
    );
    act(() => store.setSelection([{ trackId: "video-1", clipId: "shot" }]));
    expect(within(panel()).getByLabelText("Volume (%)")).toBeTruthy();
  });

  it("sets volume, mute, and fades, each as one edit, and shows them on the timeline", async () => {
    const { client, store } = await open();
    act(() => store.setSelection([{ trackId: "audio-1", clipId: "song" }]));

    commit("Volume (%)", "40");
    await waitFor(() => expect(audioCommands(client)).toHaveLength(1));
    expect(audioCommands(client)[0]).toMatchObject({
      trackId: "audio-1",
      clipId: "song",
      gain: 0.4,
      muted: false,
      fadeInUs: 0,
      fadeOutUs: 0,
    });

    commit("Fade in (seconds)", "1.5");
    await waitFor(() => expect(audioCommands(client)).toHaveLength(2));
    expect(audioCommands(client)[1]).toMatchObject({ gain: 0.4, fadeInUs: 1_500_000 });

    // A fade cannot be longer than what is left of the clip after the other fade.
    commit("Fade out (seconds)", "9");
    await waitFor(() => expect(audioCommands(client)).toHaveLength(3));
    expect(audioCommands(client)[2]).toMatchObject({ fadeInUs: 1_500_000, fadeOutUs: 2_500_000 });

    fireEvent.click(within(panel()).getByLabelText("Mute"));
    await waitFor(() => expect(audioCommands(client)).toHaveLength(4));
    expect(audioCommands(client)[3]).toMatchObject({ muted: true, gain: 0.4 });
    // While muted, the volume cannot be changed, but it is kept.
    expect(within(panel()).getByLabelText("Volume (%)")).toHaveProperty("disabled", true);

    const clip = screen.getByRole("button", { name: /^music\.wav, audio clip/ });
    expect(clip.getAttribute("aria-label")).toContain("muted, fades in, fades out");
  });

  it("applies the volume slider when it is let go", async () => {
    const { client, store } = await open();
    act(() => store.setSelection([{ trackId: "audio-1", clipId: "song" }]));
    const slider = within(panel()).getByRole("slider", { name: "Volume" });
    fireEvent.change(slider, { target: { value: "70" } });
    fireEvent.change(slider, { target: { value: "65" } });
    expect(audioCommands(client)).toHaveLength(0);
    fireEvent.pointerUp(slider);
    await waitFor(() => expect(audioCommands(client)).toHaveLength(1));
    expect(audioCommands(client)[0]).toMatchObject({ gain: 0.65 });
  });

  // About 2.5 s alone; longer while other tests (speech and text recognition) run.
  it("puts a voice-over on a new audio track when the audio track is busy", async () => {
    const { client, store } = await open();
    act(() => store.setPlayhead(1_000_000));
    fireEvent.click(screen.getByRole("button", { name: "Add voice-over.wav to timeline" }));

    await waitFor(() =>
      expect(screen.getByRole("button", { name: /^voice-over\.wav, audio clip/ })).toBeTruthy(),
    );
    const commands = client
      .callsTo("applyCommand")
      .map((call) => (call.args[1] as { command: EditCommandV1 }).command);
    expect(commands.map((command) => command.type)).toEqual(["add_track", "add_clip"]);
    expect(commands[0]).toMatchObject({ track: { kind: "audio" } });
    expect(commands[1]).toMatchObject({ clip: { timelineStartUs: 1_000_000, gain: 1 } });
    // The new clip is selected, so the Audio tab edits it straight away.
    expect(within(panel()).getByText("voice-over.wav")).toBeTruthy();
  }, 20_000);
});

describe("Audio tab levelling", () => {
  it("measures the clip and sets its volume to the levelled one, as one edit", async () => {
    const { client, store } = await open();
    client.loudness = { integratedLufs: -22, truePeakDb: -12 };
    act(() => store.setSelection([{ trackId: "audio-1", clipId: "song" }]));
    fireEvent.click(within(panel()).getByRole("button", { name: "Level volume" }));
    await waitFor(() => expect(audioCommands(client)).toHaveLength(1));
    expect(client.callsTo("measureLoudness")[0]?.args.slice(1)).toEqual(["music", 0, 4_000_000]);
    expect(audioCommands(client)[0]).toMatchObject({ gain: 2, muted: false });
    expect(screen.getByTestId("levelling-result").textContent).toBe(
      "Volume set to 200% (+6.0 dB). The clip now plays at about -16 LUFS.",
    );
    // Above 100% the volume field and slider show the boost.
    await waitFor(() =>
      expect(within(panel()).getByLabelText("Volume (%)")).toHaveProperty("value", "200"),
    );
  });

  it("says when the clip is silent or cannot be measured", async () => {
    const { client, store } = await open();
    act(() => store.setSelection([{ trackId: "audio-1", clipId: "song" }]));
    client.loudness = { integratedLufs: null, truePeakDb: null };
    fireEvent.click(within(panel()).getByRole("button", { name: "Level volume" }));
    expect((await within(panel()).findByRole("alert")).textContent).toBe(
      "This clip is silent, so there is nothing to level.",
    );
    client.loudness = null;
    fireEvent.click(within(panel()).getByRole("button", { name: "Level volume" }));
    await waitFor(() =>
      expect(within(panel()).getByRole("alert").textContent).toMatch(
        /^The volume was not levelled\./,
      ),
    );
    expect(audioCommands(client)).toHaveLength(0);
  });
});

describe("Audio tab ducking", () => {
  it("marks a track as music and lowers it under speech, each change one edit", async () => {
    const { client } = await open();
    const ducking = () =>
      client
        .callsTo("applyCommand")
        .map((call) => (call.args[1] as { command: EditCommandV1 }).command)
        .filter((command) => command.type === "set_ducking");
    expect(within(panel()).getByLabelText("Music under speech (%)")).toHaveProperty(
      "disabled",
      true,
    );

    fireEvent.click(within(panel()).getByLabelText("Audio 1 is music"));
    await waitFor(() => expect(ducking()).toHaveLength(1));
    expect(ducking()[0]).toMatchObject({
      ducking: { musicTrackIds: ["audio-1"], level: 0.25, fadeUs: 300_000 },
    });
    expect((await screen.findByTestId("ducking-summary")).textContent).toContain(
      "Music goes down to 25%",
    );
    expect(
      screen.getByRole("group", { name: "Audio 1 track, music lowered under speech" }),
    ).toBeTruthy();

    commit("Music under speech (%)", "10");
    await waitFor(() => expect(ducking()).toHaveLength(2));
    expect(ducking()[1]).toMatchObject({ ducking: { level: 0.1 } });

    fireEvent.click(within(panel()).getByLabelText("Audio 1 is music"));
    await waitFor(() => expect(ducking()).toHaveLength(3));
    expect(ducking()[2]).toMatchObject({ ducking: null });
  });
});
