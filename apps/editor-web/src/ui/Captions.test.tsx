// @vitest-environment jsdom
import type { ClipV1, EditCommandV1, ProjectSnapshotV1 } from "@opencut/contracts";
import { ProjectBuilder } from "@opencut/test-fixtures/builders";
import { MEDIA_FIXTURES } from "@opencut/test-fixtures/media";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import { createCoreCommandRegistry } from "../commands/core-commands.js";
import { createEditorStore } from "../store/editor-store.js";
import { FakeServiceClient, sequentialIds } from "../test-support/fake-service.js";
import { fakePreviewEnvironment } from "../test-support/fake-preview.js";
import { App } from "./App.js";
import { showTool } from "../test-support/inspector.js";

afterEach(() => {
  cleanup();
});

const SENTENCES = [
  ["Today", 0, 400_000],
  ["we", 500_000, 700_000],
  ["learn", 800_000, 1_200_000],
  ["halves.", 1_300_000, 1_800_000],
  ["Then", 2_500_000, 2_800_000],
  ["quarters.", 2_900_000, 3_500_000],
] as const;

/** A 6 s lesson on Video 1 with an empty Captions 1 track and a transcript of two sentences. */
function lesson(): ProjectSnapshotV1 {
  const builder = new ProjectBuilder("captions-ui").named("Fractions");
  builder.withAsset(MEDIA_FIXTURES.youtubeImage, {
    id: "lecture",
    kind: "video",
    sourceUri: "file:///media/lesson.mp4",
    probe: {
      format: "mp4",
      durationUs: 6_000_000,
      sizeBytes: 1,
      streams: [
        {
          index: 0,
          kind: "audio",
          codec: "aac",
          durationUs: 6_000_000,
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
  builder.withTrack("caption", { id: "captions-1" });
  builder.withClip("video-1", "lecture", {
    id: "a",
    timelineStartUs: 0,
    timelineDurationUs: 6_000_000,
    sourceStartUs: 0,
    sourceDurationUs: 6_000_000,
    gain: 1,
  });
  const snapshot = builder.build();
  snapshot.transcripts["t"] = {
    schemaVersion: 1,
    id: "t",
    assetId: "lecture",
    language: "en",
    status: "completed",
    failedRanges: [],
    segments: [
      {
        id: "s",
        text: "",
        startUs: 0,
        endUs: 3_500_000,
        words: SENTENCES.map(([text, startUs, endUs], index) => ({
          id: `w${String(index)}`,
          text,
          startUs,
          endUs,
          confidence: null,
        })),
      },
    ],
  };
  return snapshot;
}

async function open(snapshot = lesson()) {
  const client = new FakeServiceClient(snapshot);
  client.applyEdits = true;
  const store = createEditorStore({ client, createId: sequentialIds("c") });
  const preview = fakePreviewEnvironment();
  render(
    <App
      store={store}
      registry={createCoreCommandRegistry()}
      isApple={false}
      keyboardTarget={window}
      previewEnvironment={preview.environment}
    />,
  );
  await act(() => store.openProject(snapshot.projectId));
  await screen.findByRole("heading", { level: 2, name: snapshot.name });
  showTool("Captions");
  return { client, store, preview };
}

function commands(client: FakeServiceClient): EditCommandV1[] {
  return client
    .callsTo("applyCommand")
    .map((call) => (call.args[1] as { command: EditCommandV1 }).command);
}

function captionClips(
  store: ReturnType<typeof createEditorStore>,
  trackId = "captions-1",
): ClipV1[] {
  const snapshot = store.getState().project.snapshot;
  return (
    snapshot?.variants[snapshot.activeVariantId]?.tracks.find((track) => track.id === trackId)
      ?.clips ?? []
  );
}

function captionText(clip: ClipV1 | undefined): string {
  return clip?.generatedContent?.type === "caption" ? clip.generatedContent.text : "";
}

describe("Caption generation", () => {
  it("creates captions from the transcript in one undoable edit and keeps the transcript", async () => {
    const { client, store } = await open();
    const before = structuredClone(store.getState().project.snapshot?.transcripts);
    const generator = screen.getByRole("group", { name: "Generate captions" });
    fireEvent.click(within(generator).getByRole("button", { name: "Generate captions" }));

    await waitFor(() => expect(captionClips(store)).toHaveLength(2));
    expect(commands(client).map((command) => command.type)).toEqual(["set_caption_clips"]);
    expect(
      captionClips(store).map((clip) => [
        captionText(clip),
        clip.timelineStartUs,
        clip.timelineStartUs + clip.timelineDurationUs,
      ]),
    ).toEqual([
      ["Today we learn halves.", 0, 1_800_000],
      ["Then quarters.", 2_500_000, 3_500_000],
    ]);
    expect(store.getState().project.snapshot?.transcripts).toEqual(before);
    expect(screen.getByTestId("edit-announcement").textContent).toBe(
      "Created 2 captions. The transcript is unchanged.",
    );
    // The captions appear on the Timeline.
    expect(
      within(screen.getByRole("group", { name: "Captions 1 track" })).getAllByRole("button"),
    ).toHaveLength(2);
  });

  it("asks before replacing captions and can use a new caption track", async () => {
    const { client, store } = await open();
    const generator = () => screen.getByRole("group", { name: "Generate captions" });
    fireEvent.click(within(generator()).getByRole("button", { name: "Generate captions" }));
    await waitFor(() => expect(captionClips(store)).toHaveLength(2));
    // The button stays disabled until generation has finished, a moment after the clips.
    await waitFor(() =>
      expect(
        (
          within(generator()).getByRole("button", {
            name: "Generate captions",
          }) as HTMLButtonElement
        ).disabled,
      ).toBe(false),
    );

    fireEvent.click(within(generator()).getByRole("button", { name: "Generate captions" }));
    expect(within(generator()).getByRole("alert").textContent).toContain(
      "Replace the 2 captions on Captions 1? You can undo this.",
    );
    fireEvent.click(within(generator()).getByRole("button", { name: "Keep current captions" }));
    expect(commands(client)).toHaveLength(1);

    fireEvent.change(within(generator()).getByLabelText("Captions track"), {
      target: { value: "new" },
    });
    fireEvent.click(within(generator()).getByRole("button", { name: "Generate captions" }));
    await waitFor(() => expect(commands(client)).toHaveLength(3));
    const [, addTrack, setClips] = commands(client);
    expect(addTrack).toMatchObject({
      type: "add_track",
      track: { kind: "caption", rippleEnabled: true },
    });
    expect(setClips).toMatchObject({
      type: "set_caption_clips",
      trackId: addTrack?.type === "add_track" ? addTrack.track.id : "",
    });
    expect(screen.getByRole("group", { name: "Captions 2 track" })).toBeTruthy();
  });
});

describe("Caption inspector", () => {
  async function withCaptions() {
    const opened = await open();
    fireEvent.click(
      within(screen.getByRole("group", { name: "Generate captions" })).getByRole("button", {
        name: "Generate captions",
      }),
    );
    await waitFor(() => expect(captionClips(opened.store)).toHaveLength(2));
    const first = captionClips(opened.store)[0];
    if (first === undefined) throw new Error("No caption");
    act(() => opened.store.setSelection([{ trackId: "captions-1", clipId: first.id }]));
    return { ...opened, first };
  }

  it("edits text and timing without changing the transcript, and Preview redraws", async () => {
    const { client, store, first, preview } = await withCaptions();
    const form = screen.getByRole("form", { name: "Edit caption on Captions 1" });
    expect((within(form).getByLabelText("Caption text") as HTMLTextAreaElement).value).toBe(
      "Today we learn halves.",
    );
    expect((within(form).getByLabelText("Start (seconds)") as HTMLInputElement).value).toBe(
      "0.000",
    );

    fireEvent.change(within(form).getByLabelText("Caption text"), {
      target: { value: "Today: halves" },
    });
    fireEvent.change(within(form).getByLabelText("Start (seconds)"), { target: { value: "0.2" } });
    fireEvent.change(within(form).getByLabelText("End (seconds)"), { target: { value: "0:02" } });
    fireEvent.click(within(form).getByRole("button", { name: "Apply caption changes" }));

    await waitFor(() => expect(commands(client).at(-1)?.type).toBe("update_caption"));
    expect(commands(client).at(-1)).toMatchObject({
      clipId: first.id,
      text: "Today: halves",
      range: { startUs: 200_000, endUs: 2_000_000 },
    });
    await waitFor(() => expect(captionText(captionClips(store)[0])).toBe("Today: halves"));
    expect(
      store
        .getState()
        .project.snapshot?.transcripts["t"]?.segments[0]?.words.map((word) => word.text),
    ).toEqual(SENTENCES.map(([text]) => text));
    // Preview shows the edited caption at a time inside it.
    act(() => store.setPlayhead(1_000_000));
    act(() => preview.tick());
    expect(preview.drawn.filter((call) => call.op === "text").at(-1)?.value).toBe("Today: halves");
  });

  it("refuses invalid or overlapping timing and explains why", async () => {
    const { client } = await withCaptions();
    const form = screen.getByRole("form", { name: "Edit caption on Captions 1" });
    const apply = within(form).getByRole("button", { name: "Apply caption changes" });
    const end = within(form).getByLabelText("End (seconds)");

    fireEvent.change(end, { target: { value: "abc" } });
    expect(within(form).getByRole("alert").textContent).toBe(
      "Enter times in seconds, for example 12.5 or 1:02.5.",
    );
    expect(end.getAttribute("aria-invalid")).toBe("true");
    expect(apply).toHaveProperty("disabled", true);
    fireEvent.change(end, { target: { value: "3" } });
    expect(within(form).getByRole("alert").textContent).toBe(
      "The caption would overlap another caption on this track.",
    );
    fireEvent.change(end, { target: { value: "9" } });
    expect(within(form).getByRole("alert").textContent).toBe(
      "The caption must end by 00:06.000, the end of the timeline.",
    );
    fireEvent.change(end, { target: { value: "0" } });
    expect(within(form).getByRole("alert").textContent).toBe(
      "The caption must end after it starts.",
    );
    expect(commands(client).map((command) => command.type)).toEqual(["set_caption_clips"]);
  });

  it("applies a style to every caption on the track in one edit", async () => {
    const { client, store } = await withCaptions();
    const form = screen.getByRole("form", { name: "Edit caption on Captions 1" });
    fireEvent.change(within(form).getByLabelText("Font size (pixels)"), {
      target: { value: "64" },
    });
    fireEvent.change(within(form).getByLabelText("Text color"), { target: { value: "#ffd500" } });
    fireEvent.click(within(form).getByLabelText("No background"));
    fireEvent.change(within(form).getByLabelText("Alignment"), { target: { value: "left" } });
    fireEvent.click(
      within(form).getByRole("button", { name: "Apply style to all captions on Captions 1" }),
    );

    await waitFor(() => expect(commands(client)).toHaveLength(2));
    expect(commands(client)[1]?.type).toBe("set_caption_clips");
    await waitFor(() =>
      expect(
        captionClips(store).map((clip) =>
          clip.generatedContent?.type === "caption" ? clip.generatedContent.style : null,
        ),
      ).toEqual([
        {
          fontFamily: "sans-serif",
          fontSizePx: 64,
          color: "#ffd500",
          backgroundColor: null,
          align: "left",
        },
        {
          fontFamily: "sans-serif",
          fontSizePx: 64,
          color: "#ffd500",
          backgroundColor: null,
          align: "left",
        },
      ]),
    );
    // Text and timing are untouched.
    expect(captionClips(store).map(captionText)).toEqual([
      "Today we learn halves.",
      "Then quarters.",
    ]);
  });

  it("is shown only for a single selected caption", async () => {
    const { store } = await withCaptions();
    act(() => store.setSelection([{ trackId: "video-1", clipId: "a" }]));
    expect(screen.queryByRole("form", { name: "Edit caption on Captions 1" })).toBeNull();
  });
});

describe("Caption files", () => {
  const files = () => screen.getByRole("group", { name: "Caption files" });
  const upload = (contents: string, name = "lesson.srt") =>
    fireEvent.change(within(files()).getByLabelText("Import a caption file (.srt or .vtt)"), {
      target: { files: [new File([contents], name, { type: "text/plain" })] },
    });
  const SRT =
    "1\n00:00:00,500 --> 00:00:02,000\nToday we learn\n\n2\n00:00:02,500 --> 00:00:09,000\nhalves.\n";

  it("imports an SRT file onto the caption track, cut to the timeline, in one edit", async () => {
    const { client, store } = await open();
    upload(SRT);
    await waitFor(() => expect(captionClips(store)).toHaveLength(2));
    expect(
      captionClips(store).map((clip) => [
        clip.timelineStartUs,
        clip.timelineDurationUs,
        clip.generatedContent?.type === "caption" ? clip.generatedContent.text : "",
      ]),
    ).toEqual([
      [500_000, 1_500_000, "Today we learn"],
      // The second runs past the 6 s timeline, so it ends there.
      [2_500_000, 3_500_000, "halves."],
    ]);
    expect(commands(client).map((command) => command.type)).toEqual(["set_caption_clips"]);
    expect(screen.getByTestId("edit-announcement").textContent).toBe("Imported 2 captions.");
  });

  it("asks before replacing captions, and explains a file with none", async () => {
    const { client, store } = await open();
    upload(SRT);
    await waitFor(() => expect(captionClips(store)).toHaveLength(2));
    upload("WEBVTT\n\n00:01.000 --> 00:02.000\nOnly one\n", "other.vtt");
    const ask = await within(files()).findByRole("alert");
    expect(ask.textContent).toContain(
      "Replace the 2 captions on Captions 1 with other.vtt? You can undo this.",
    );
    fireEvent.click(within(files()).getByRole("button", { name: "Replace captions" }));
    await waitFor(() => expect(captionClips(store)).toHaveLength(1));
    expect(commands(client)).toHaveLength(2);

    fireEvent.change(within(files()).getByLabelText("Import onto"), { target: { value: "new" } });
    upload("These are notes, not captions.", "notes.txt");
    await waitFor(() =>
      expect(screen.getByTestId("edit-announcement").textContent).toMatch(
        /^No captions were found/,
      ),
    );
    expect(commands(client)).toHaveLength(2);
  });

  it("downloads a caption track as SRT and WebVTT", async () => {
    const { store } = await open();
    upload(SRT);
    await waitFor(() => expect(captionClips(store)).toHaveLength(2));
    const saved: { name: string; text: string }[] = [];
    const created: Blob[] = [];
    URL.createObjectURL = (blob: Blob) => {
      created.push(blob);
      return `blob:${String(created.length)}`;
    };
    URL.revokeObjectURL = () => undefined;
    const click = HTMLAnchorElement.prototype.click;
    HTMLAnchorElement.prototype.click = function (this: HTMLAnchorElement) {
      saved.push({ name: this.download, text: this.href });
    };
    try {
      fireEvent.click(within(files()).getByRole("button", { name: "Download Captions 1 as SRT" }));
      fireEvent.click(
        within(files()).getByRole("button", { name: "Download Captions 1 as WebVTT" }),
      );
    } finally {
      HTMLAnchorElement.prototype.click = click;
    }
    expect(saved.map((item) => item.name)).toEqual([
      "fractions-captions-1.srt",
      "fractions-captions-1.vtt",
    ]);
    const text = (blob: Blob) =>
      new Promise<string>((resolve) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result));
        reader.readAsText(blob);
      });
    expect(await text(created[0]!)).toBe(
      "1\n00:00:00,500 --> 00:00:02,000\nToday we learn\n\n2\n00:00:02,500 --> 00:00:06,000\nhalves.\n",
    );
    expect((await text(created[1]!)).startsWith("WEBVTT\n\n00:00:00.500 --> 00:00:02.000")).toBe(
      true,
    );
  });
});
