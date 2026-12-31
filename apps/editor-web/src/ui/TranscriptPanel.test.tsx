// @vitest-environment jsdom
import type { ProjectSnapshotV1, TranscriptV1, TranscriptionV1 } from "@opencut/contracts";
import { ProjectBuilder } from "@opencut/test-fixtures/builders";
import { MEDIA_FIXTURES } from "@opencut/test-fixtures/media";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import { createCoreCommandRegistry } from "../commands/core-commands.js";
import { createEditorStore } from "../store/editor-store.js";
import {
  createEventRecorder,
  FakeServiceClient,
  sequentialIds,
} from "../test-support/fake-service.js";
import { fakePreviewEnvironment } from "../test-support/fake-preview.js";
import { App } from "./App.js";

afterEach(() => {
  cleanup();
});

const WORDS = ["Today", "we", "learn", "um", "about", "fractions"];

/**
 * A 10 s lesson on Video 1 from source 0 at 0-6 s, plus source 8-10 s at 6-8 s.
 * Its transcript has six 0.5 s words starting every second from source 0.
 */
function lesson(withTranscript = true): ProjectSnapshotV1 {
  const builder = new ProjectBuilder("transcript-panel").named("Fractions");
  builder.withAsset(MEDIA_FIXTURES.youtubeImage, {
    id: "lecture",
    kind: "video",
    sourceUri: "file:///media/lesson.mp4",
    probe: {
      format: "mp4",
      durationUs: 10_000_000,
      sizeBytes: 1,
      streams: [
        {
          index: 0,
          kind: "video",
          codec: "h264",
          durationUs: 10_000_000,
          width: 1280,
          height: 720,
          frameRate: 30,
          sampleRate: null,
          channels: null,
        },
        {
          index: 1,
          kind: "audio",
          codec: "aac",
          durationUs: 10_000_000,
          width: null,
          height: null,
          frameRate: null,
          sampleRate: 48_000,
          channels: 2,
        },
      ],
    },
  });
  builder.withTrack("video", { id: "video-1" });
  builder.withClip("video-1", "lecture", {
    id: "a",
    timelineStartUs: 0,
    timelineDurationUs: 6_000_000,
    sourceStartUs: 0,
    sourceDurationUs: 6_000_000,
    gain: 1,
  });
  builder.withClip("video-1", "lecture", {
    id: "b",
    timelineStartUs: 6_000_000,
    timelineDurationUs: 2_000_000,
    sourceStartUs: 8_000_000,
    sourceDurationUs: 2_000_000,
    gain: 1,
  });
  const snapshot = builder.build();
  if (withTranscript) {
    const transcript: TranscriptV1 = {
      schemaVersion: 1,
      id: "transcript-1",
      assetId: "lecture",
      language: "en",
      status: "partial",
      failedRanges: [{ startUs: 8_000_000, endUs: 10_000_000 }],
      segments: [
        {
          id: "s1",
          text: WORDS.join(" "),
          startUs: 0,
          endUs: 5_500_000,
          words: WORDS.map((text, index) => ({
            id: `w${String(index)}`,
            text,
            startUs: index * 1_000_000,
            endUs: index * 1_000_000 + 500_000,
            confidence: 0.9,
          })),
        },
      ],
    };
    snapshot.transcripts["transcript-1"] = transcript;
  }
  return snapshot;
}

async function openPanel(
  snapshot = lesson(),
  configure: (client: FakeServiceClient) => void = () => undefined,
) {
  const client = new FakeServiceClient(snapshot);
  client.applyEdits = true;
  configure(client);
  const recorder = createEventRecorder();
  const store = createEditorStore({
    client,
    connectEvents: recorder.connectEvents,
    createId: sequentialIds("t"),
  });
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
  const heading = await screen.findByRole("heading", { level: 2, name: snapshot.name });
  // Opening a project moves focus to its heading. Wait for that so it cannot land later
  // and take focus away from what a test checks.
  await waitFor(() => expect(document.activeElement).toBe(heading));
  return { client, store, recorder };
}

const remoteProvider = {
  id: "remote-asr",
  name: "Cloud captions",
  destination: "asr.example.test",
  location: "remote" as const,
  contentCategories: ["audio" as const],
  supportsWordTiming: true,
  languages: ["en", "fr"],
};

function selectedWords(): string[] {
  return Array.from(
    screen
      .getByRole("listbox", { name: "Transcript of lesson.mp4" })
      .querySelectorAll('[aria-selected="true"]'),
    (element) => element.textContent ?? "",
  );
}

describe("Transcript panel: transcription", () => {
  it("shows what will be sent and where, and sends only after confirmation", async () => {
    const { client } = await openPanel(lesson(false), (fake) => {
      fake.transcriptionProviders = [remoteProvider];
      fake.firstTransfer = true;
    });
    fireEvent.click(screen.getByRole("button", { name: "Transcribe lesson.mp4…" }));
    const form = await screen.findByRole("form", { name: "Transcribe lesson.mp4" });
    fireEvent.change(within(form).getByLabelText("Spoken language"), { target: { value: "fr" } });
    fireEvent.click(within(form).getByRole("button", { name: "Review what will be sent" }));

    const confirm = await screen.findByRole("group", { name: "Confirm transcription" });
    expect(within(confirm).getByRole("alert").textContent).toBe(
      "This is the first time this project sends content to asr.example.test.",
    );
    expect(screen.getByTestId("transcription-disclosure").textContent).toBe(
      "Audio from lesson.mp4 (00:00.000 to 00:10.000) will be sent to asr.example.test (Cloud captions) to be transcribed in French. Only the audio is sent: not the project, its name, or other files.",
    );
    // Preparing records consent but sends nothing.
    expect(client.callsTo("createTranscriptionConsent")[0]?.args[1]).toMatchObject({
      providerId: "remote-asr",
      assetId: "lecture",
      ranges: [],
    });
    expect(client.callsTo("startTranscription")).toEqual([]);
    const send = within(confirm).getByRole("button", { name: "Send audio and transcribe" });
    // The panel moves focus in an effect that runs just after the new controls appear.
    await waitFor(() => expect(document.activeElement).toBe(send));

    fireEvent.click(send);
    await waitFor(() => expect(client.callsTo("startTranscription")).toHaveLength(1));
    expect(client.callsTo("startTranscription")[0]?.args[1]).toMatchObject({
      assetId: "lecture",
      language: "fr",
      consentRecordId: expect.stringMatching(/^consent-t-/) as string,
      ranges: [{ startUs: 0, endUs: 10_000_000 }],
    });
    expect((await screen.findByTestId("transcription-status-lecture")).textContent).toBe(
      "Transcription is waiting to start.",
    );
    expect(screen.getByRole("button", { name: "Transcribe lesson.mp4…" })).toHaveProperty(
      "disabled",
      true,
    );
  });

  it("says that speech recognition on this computer sends nothing, and names languages", async () => {
    const { client } = await openPanel(lesson(false), (fake) => {
      fake.transcriptionProviders = [
        {
          ...remoteProvider,
          id: "whisper-local",
          name: "Speech recognition on this computer (Whisper)",
          destination: "This computer",
          location: "local",
          languages: ["sw", "en", "fr"],
        },
      ];
    });
    fireEvent.click(screen.getByRole("button", { name: "Transcribe lesson.mp4…" }));
    const form = await screen.findByRole("form", { name: "Transcribe lesson.mp4" });
    const language = within(form).getByLabelText("Spoken language");
    expect([...language.querySelectorAll("option")].map((option) => option.textContent)).toEqual([
      "English",
      "French",
      "Swahili",
    ]);
    fireEvent.change(language, { target: { value: "sw" } });
    fireEvent.click(within(form).getByRole("button", { name: "Review what will be sent" }));
    const confirm = await screen.findByRole("group", { name: "Confirm transcription" });
    expect(screen.getByTestId("transcription-disclosure").textContent).toBe(
      "Audio from lesson.mp4 (00:00.000 to 00:10.000) will be transcribed in Swahili by Speech recognition on this computer (Whisper). It stays on this computer; nothing is sent over the network.",
    );
    fireEvent.click(within(confirm).getByRole("button", { name: "Transcribe" }));
    await waitFor(() => expect(client.callsTo("startTranscription")).toHaveLength(1));
    expect(client.callsTo("startTranscription")[0]?.args[1]).toMatchObject({ language: "sw" });
  });

  it("sends nothing when cancelled at the review step", async () => {
    const { client } = await openPanel(lesson(false), (fake) => {
      fake.transcriptionProviders = [remoteProvider];
    });
    fireEvent.click(screen.getByRole("button", { name: "Transcribe lesson.mp4…" }));
    fireEvent.click(await screen.findByRole("button", { name: "Review what will be sent" }));
    const confirm = await screen.findByRole("group", { name: "Confirm transcription" });
    expect(within(confirm).queryByRole("alert")).toBeNull();
    fireEvent.click(within(confirm).getByRole("button", { name: "Cancel" }));
    expect(client.callsTo("startTranscription")).toEqual([]);
    expect(screen.getByRole("button", { name: "Transcribe lesson.mp4…" })).toBeTruthy();
  });

  it("says so when no transcription service is configured", async () => {
    await openPanel(lesson(false));
    fireEvent.click(screen.getByRole("button", { name: "Transcribe lesson.mp4…" }));
    expect(
      (await screen.findByText(/No transcription service is configured/)).textContent,
    ).toContain("Nothing was sent.");
  });

  it("shows live status and names missing parts after a partial transcription", async () => {
    const { recorder } = await openPanel();
    const operation: TranscriptionV1 = {
      schemaVersion: 1,
      id: "op-1",
      projectId: "p",
      assetId: "lecture",
      transcriptId: "transcript-1",
      providerId: "remote-asr",
      consentRecordId: "c",
      language: "en",
      status: "partial",
      ranges: [{ startUs: 0, endUs: 10_000_000 }],
      completedRanges: [{ startUs: 0, endUs: 8_000_000 }],
      failedRanges: [
        {
          range: { startUs: 8_000_000, endUs: 10_000_000 },
          code: "X",
          message: "The transcription service could not transcribe this part.",
        },
      ],
      errorCode: null,
      errorMessage: null,
      createdAt: "2025-01-01T00:00:00.000Z",
      updatedAt: "2025-01-01T00:00:01.000Z",
    };
    act(() =>
      recorder.connections[0]?.handlers.onEvent({
        schemaVersion: 1,
        eventId: "e1",
        projectId: "p",
        occurredAt: operation.updatedAt,
        type: "transcription.changed",
        payload: operation,
      }),
    );
    expect(screen.getByTestId("transcription-status-lecture").textContent).toBe(
      "Transcription finished with 1 part missing. The rest of the transcript and the project are unchanged.",
    );
    expect(
      screen.getByRole("list", { name: "Parts that could not be transcribed" }).textContent,
    ).toBe("Source 00:08.000 to 00:10.000 could not be transcribed.");
  });
});

describe("Transcript panel: editing", () => {
  it("moves and extends the word selection with the keyboard without moving the playhead", async () => {
    const { store } = await openPanel();
    const list = screen.getByRole("listbox", { name: "Transcript of lesson.mp4" });
    list.focus();
    fireEvent.keyDown(list, { key: "ArrowRight" });
    fireEvent.keyDown(list, { key: "ArrowRight" });
    fireEvent.keyDown(list, { key: "ArrowRight", shiftKey: true });
    expect(selectedWords()).toEqual(["learn", "um"]);
    // The global step-forward shortcut did not run.
    expect(store.getState().playheadUs).toBe(0);
    expect(list.getAttribute("aria-activedescendant")).toMatch(/w3$/);

    fireEvent.keyDown(list, { key: "Enter" });
    expect(store.getState().playheadUs).toBe(3_000_000);
    fireEvent.keyDown(list, { key: "Escape" });
    expect(selectedWords()).toEqual([]);
  });

  it("highlights the word under the playhead", async () => {
    const { store } = await openPanel();
    act(() => store.setPlayhead(4_200_000));
    expect(document.querySelector('[data-current="true"]')?.textContent).toBe("about");
    act(() => store.setPlayhead(4_700_000));
    expect(document.querySelector('[data-current="true"]')).toBeNull();
  });

  it("proposes removal, previews it, and removes exactly that range when approved", async () => {
    const { client, store } = await openPanel();
    // Click "um", shift-click to extend to "about".
    fireEvent.click(screen.getByRole("option", { name: "um" }));
    expect(store.getState().playheadUs).toBe(3_000_000);
    fireEvent.click(screen.getByRole("option", { name: "about" }), { shiftKey: true });
    expect(selectedWords()).toEqual(["um", "about"]);

    fireEvent.keyDown(screen.getByRole("listbox"), { key: "Delete" });
    const proposal = await screen.findByTestId("transcript-proposal");
    expect(proposal.textContent).toContain(
      'Remove "um about" from the timeline: 00:03.000 to 00:04.500 (1.50 s). Later clips move earlier to close the gap. You can undo this.',
    );
    // Nothing changed yet; the Timeline shows the proposed range.
    expect(client.callsTo("applyCommand")).toEqual([]);
    expect(
      screen
        .getAllByTestId("timeline-proposal")
        .map((element) => [element.style.left, element.style.width]),
    ).toEqual([["240px", "120px"]]);
    const approve = within(proposal).getByRole("button", { name: "Approve removal" });
    // The panel moves focus in an effect that runs just after the new controls appear.
    await waitFor(() => expect(document.activeElement).toBe(approve));

    fireEvent.click(approve);
    await waitFor(() => expect(client.callsTo("applyCommand")).toHaveLength(1));
    expect((client.callsTo("applyCommand")[0]?.args[1] as { command: unknown }).command).toEqual({
      type: "remove_timeline_range",
      variantId: store.getState().project.snapshot?.activeVariantId,
      range: { startUs: 3_000_000, endUs: 4_500_000 },
    });
    await waitFor(() => expect(store.getState().pendingEdits).toBe(0));
    const clips =
      store.getState().project.snapshot?.variants[
        store.getState().project.snapshot?.activeVariantId ?? ""
      ]?.tracks[0]?.clips ?? [];
    expect(
      clips
        .map((clip) => [clip.timelineStartUs, clip.timelineDurationUs, clip.sourceStartUs])
        .sort((x, y) => x[0]! - y[0]!),
    ).toEqual([
      [0, 3_000_000, 0],
      [3_000_000, 1_500_000, 4_500_000],
      [4_500_000, 2_000_000, 8_000_000],
    ]);
    expect(screen.queryByTestId("transcript-proposal")).toBeNull();
    expect(screen.getByTestId("edit-announcement").textContent).toBe(
      'Removed "um about" (1.50 s) and closed the gap.',
    );
    expect(store.getState().playheadUs).toBe(3_000_000);
    // The removed words are no longer on the timeline; the Transcript itself is unchanged.
    expect(screen.getByRole("option", { name: "um" }).getAttribute("data-on-timeline")).toBe(
      "false",
    );
    expect(
      store.getState().project.snapshot?.transcripts["transcript-1"]?.segments[0]?.words,
    ).toHaveLength(6);
  });

  it("dismisses a proposal without changes and explains words not on the timeline", async () => {
    const { client, store } = await openPanel();
    fireEvent.click(screen.getByRole("option", { name: "fractions" }));
    fireEvent.click(screen.getByRole("button", { name: "Remove selected words" }));
    const proposal = await screen.findByTestId("transcript-proposal");
    fireEvent.click(within(proposal).getByRole("button", { name: "Dismiss" }));
    expect(screen.queryByTestId("transcript-proposal")).toBeNull();
    expect(client.callsTo("applyCommand")).toEqual([]);

    // Source 6-8 s is not used by any clip.
    const snapshot = lesson();
    const segment = snapshot.transcripts["transcript-1"]?.segments[0];
    if (segment === undefined) throw new Error("No segment");
    segment.words.push({
      id: "w-gap",
      text: "skipped",
      startUs: 6_500_000,
      endUs: 7_000_000,
      confidence: null,
    });
    segment.endUs = 7_000_000;
    cleanup();
    const second = await openPanel(snapshot);
    expect(screen.getByRole("option", { name: "skipped" }).getAttribute("data-on-timeline")).toBe(
      "false",
    );
    fireEvent.click(screen.getByRole("option", { name: "skipped" }));
    fireEvent.click(screen.getByRole("button", { name: "Remove selected words" }));
    expect(screen.queryByTestId("transcript-proposal")).toBeNull();
    expect(screen.getByTestId("edit-announcement").textContent).toBe(
      "The selected words are not on the timeline.",
    );
    expect(second.store.getState().pendingEdits).toBe(0);
    expect(store).toBeDefined();
  });
});
