// @vitest-environment jsdom
import type { ProjectSnapshotV1 } from "@opencut/contracts";
import { ProjectBuilder } from "@opencut/test-fixtures/builders";
import { MEDIA_FIXTURES } from "@opencut/test-fixtures/media";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import { createCoreCommandRegistry } from "../commands/core-commands.js";
import { activeVariant, createEditorStore } from "../store/editor-store.js";
import { fakePreviewEnvironment } from "../test-support/fake-preview.js";
import { FakeServiceClient, sequentialIds } from "../test-support/fake-service.js";
import { App } from "./App.js";

afterEach(() => {
  cleanup();
});

const S = 1_000_000;

/** A 30 s screen recording with speech at 0-2 s, 10-12 s and 28-30 s. */
function lesson(transcribed = true): ProjectSnapshotV1 {
  const builder = new ProjectBuilder("pauses").named("Coding");
  const video = MEDIA_FIXTURES.youtubeImage.expectedProbe.streams[0]!;
  builder.withAsset(MEDIA_FIXTURES.youtubeImage, {
    id: "rec",
    kind: "video",
    sourceUri: "file:///media/screen.mp4",
    probe: {
      format: "mp4",
      durationUs: 30 * S,
      sizeBytes: 1,
      streams: [
        { ...video, kind: "video", durationUs: 30 * S },
        {
          index: 1,
          kind: "audio",
          codec: "aac",
          durationUs: 30 * S,
          width: null,
          height: null,
          frameRate: null,
          sampleRate: 48_000,
          channels: 2,
        },
      ],
    },
  });
  builder.withTrack("video", { id: "v" });
  builder.withClip("v", "rec", {
    id: "screen",
    timelineStartUs: 0,
    timelineDurationUs: 30 * S,
    sourceStartUs: 0,
    sourceDurationUs: 30 * S,
    gain: 1,
  });
  if (transcribed) {
    const words = [
      [0, 2],
      [10, 12],
      [28, 30],
    ].map(([from, to], index) => ({
      id: `w${String(index)}`,
      text: "word",
      startUs: from! * S,
      endUs: to! * S,
      confidence: 1,
    }));
    builder.withTranscript("rec", [{ id: "s", text: "words", startUs: 0, endUs: 30 * S, words }]);
  }
  return builder.build();
}

async function open(transcribed = true) {
  const snapshot = lesson(transcribed);
  const client = new FakeServiceClient(snapshot);
  client.applyEdits = true;
  const store = createEditorStore({ client, createId: sequentialIds("p") });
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
  return { store, client };
}

const section = () => screen.getByRole("region", { name: "Speed up pauses" });

describe("speeding up pauses", () => {
  it("lists the pauses, then plays them faster in one edit", async () => {
    const { store, client } = await open();
    const card = section();
    expect(within(card).getByTestId("speed-up-summary").textContent).toBe(
      "2 pauses, 17.1 s shorter.",
    );
    expect(
      within(within(card).getByRole("list", { name: "Pauses to speed up" }))
        .getAllByRole("listitem")
        .map((item) => item.textContent),
    ).toEqual(["00:02.300 to 00:09.700 (7.4 s)", "00:12.300 to 00:27.700 (15.4 s)"]);

    // Clicking a pause moves the playhead to it.
    fireEvent.click(within(card).getByRole("button", { name: "00:12.300" }));
    expect(store.getState().playheadUs).toBe(12_300_000);

    fireEvent.change(within(card).getByLabelText("Speed"), { target: { value: "2" } });
    expect(within(card).getByTestId("speed-up-summary").textContent).toBe(
      "2 pauses, 11.4 s shorter.",
    );
    fireEvent.change(within(card).getByLabelText("Pauses longer than"), {
      target: { value: "10" },
    });
    fireEvent.change(within(card).getByLabelText("Pauses longer than"), { target: { value: "5" } });
    expect(within(card).getByTestId("speed-up-summary").textContent).toBe(
      "2 pauses, 11.4 s shorter.",
    );

    fireEvent.click(within(card).getByRole("button", { name: "Speed up 2 pauses" }));
    await waitFor(() =>
      expect(within(card).getByTestId("speed-up-announcement").textContent).toBe(
        "Sped up 2 pauses 2 times. The lesson is 11.4 s shorter. Undo brings them back.",
      ),
    );
    const variant = () => activeVariant(store.getState().project.snapshot)!;
    expect(variant().durationUs).toBe(30 * S - 11_400_000);
    expect(variant().tracks[0]!.clips).toHaveLength(5);
    // Afterwards the pauses are shorter: the 8 s one that is left is under 10 s.
    fireEvent.change(within(section()).getByLabelText("Pauses longer than"), {
      target: { value: "5" },
    });
    expect(within(section()).getByTestId("speed-up-summary").textContent).toBe(
      "1 pause, 3.9 s shorter.",
    );
    // One edit, so one Undo takes it back.
    const commands = client
      .callsTo("applyCommand")
      .map((call) => (call.args[1] as { command: { type: string } }).command.type);
    expect(commands).toEqual(["speed_up_timeline_ranges"]);
  });

  it("asks for a transcript first", async () => {
    const { store } = await open(false);
    expect(within(section()).getByTestId("speed-up-summary").textContent).toMatch(
      /^Transcribe the lesson first/,
    );
    expect(within(section()).getByRole("button", { name: "Speed up pauses" })).toHaveProperty(
      "disabled",
      true,
    );
    expect(store.getState().project.snapshot).not.toBeNull();
  });
});
