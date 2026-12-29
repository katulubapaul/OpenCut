// @vitest-environment jsdom
import type { ClipV1, EditCommandV1, ProjectSnapshotV1 } from "@opencut/contracts";
import { ProjectBuilder } from "@opencut/test-fixtures/builders";
import { MEDIA_FIXTURES } from "@opencut/test-fixtures/media";
import { BASE_TEXT_STYLE, TITLE_PRESETS } from "@opencut/timeline-core";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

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

/** A 6 s video on Video 1; with `titles`, a graphics Track with two Text Overlays. */
function lesson(titles = false): ProjectSnapshotV1 {
  const builder = new ProjectBuilder("text-tab").named("Lesson");
  builder.withAsset(MEDIA_FIXTURES.youtubeImage, {
    id: "lecture",
    kind: "video",
    sourceUri: "file:///media/lecture.mp4",
    probe: { ...MEDIA_FIXTURES.youtubeImage.expectedProbe, durationUs: 6_000_000 },
  });
  builder.withTrack("video", { id: "video-1" });
  builder.withClip("video-1", "lecture", {
    id: "shot",
    timelineStartUs: 0,
    timelineDurationUs: 6_000_000,
    sourceStartUs: 0,
    sourceDurationUs: 6_000_000,
  });
  if (titles) {
    builder.withTrack("graphic", { id: "titles", order: 5 });
    for (const [id, start, text] of [
      ["first", 0, "Fractions"],
      ["second", 3_000_000, "Halves"],
    ] as const) {
      builder.withClip("titles", null, {
        id,
        timelineStartUs: start,
        timelineDurationUs: 2_000_000,
        generatedContent: {
          type: "text",
          text,
          style: {
            fontFamily: "sans-serif",
            fontSizePx: 48,
            color: "#ffffff",
            backgroundColor: null,
            align: "center",
          },
          textStyle: BASE_TEXT_STYLE,
        },
      } as Partial<ClipV1>);
    }
  }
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
  showTool("Text");
  return { client, store };
}

const panel = () => screen.getByRole("region", { name: "Text" });

function sent(client: FakeServiceClient): EditCommandV1[] {
  return client
    .callsTo("applyCommand")
    .map((call) => (call.args[1] as { command: EditCommandV1 }).command);
}

function clipOf(store: ReturnType<typeof createEditorStore>, clipId: string) {
  const snapshot = store.getState().project.snapshot;
  return snapshot?.variants[snapshot.activeVariantId]?.tracks
    .flatMap((track) => track.clips)
    .find((clip) => clip.id === clipId);
}

const textStyle = (clip: ClipV1 | undefined) =>
  clip?.generatedContent?.type === "text" ? clip.generatedContent.textStyle : undefined;

describe("Text tab", () => {
  it("adds 3 seconds of text at the playhead on a new graphics Track above the video", async () => {
    const { client, store } = await open();
    expect(within(panel()).getByTestId("text-selection-hint")).toBeTruthy();
    act(() => store.setPlayhead(1_000_000));
    fireEvent.click(within(panel()).getByRole("button", { name: "Add text at playhead" }));
    await waitFor(() => expect(store.getState().selection.clips).toHaveLength(1));
    const [track, clip] = sent(client);
    expect(track).toMatchObject({
      type: "add_track",
      track: { kind: "graphic", order: 1 },
    });
    expect(clip).toMatchObject({
      type: "add_clip",
      clip: {
        timelineStartUs: 1_000_000,
        timelineDurationUs: 3_000_000,
        generatedContent: { type: "text", text: "Your text", textStyle: BASE_TEXT_STYLE },
      },
    });
    expect(within(panel()).getByRole("textbox", { name: "Text" })).toHaveProperty(
      "value",
      "Your text",
    );
    // More text goes on the same graphics Track.
    fireEvent.click(within(panel()).getByRole("button", { name: "Add text at playhead" }));
    await waitFor(() => expect(sent(client)).toHaveLength(3));
    expect(sent(client)[2]).toMatchObject({
      type: "add_clip",
      trackId: (track as { track: { id: string } }).track.id,
    });
  });

  it("adds text with the T shortcut, on the existing graphics Track when there is room", async () => {
    const { client, store } = await open(lesson(true));
    act(() => store.setPlayhead(5_000_000));
    fireEvent.keyDown(window, { key: "t" });
    await waitFor(() => expect(sent(client)).toHaveLength(1));
    expect(sent(client)[0]).toMatchObject({ type: "add_clip", trackId: "titles" });
  });

  it("edits multi-line text and the Text Style, each change one edit", async () => {
    const { client, store } = await open(lesson(true));
    act(() => store.setSelection([{ trackId: "titles", clipId: "first" }]));
    const text = within(panel()).getByRole("textbox", { name: "Text" });
    fireEvent.change(text, { target: { value: "Halves and\nquarters" } });
    // Typing is not applied yet, and does not run the editor's shortcuts.
    fireEvent.keyDown(text, { key: "t" });
    expect(sent(client)).toEqual([]);
    fireEvent.blur(text);
    await waitFor(() =>
      expect(clipOf(store, "first")?.generatedContent).toMatchObject({
        text: "Halves and\nquarters",
      }),
    );

    // A font without italics or heavy weights clamps the style to what it has.
    fireEvent.change(within(panel()).getByRole("combobox", { name: "Font" }), {
      target: { value: "bebas_neue" },
    });
    await waitFor(() =>
      expect(textStyle(clipOf(store, "first"))).toMatchObject({
        fontId: "bebas_neue",
        fontWeight: 400,
        italic: false,
      }),
    );
    expect(
      within(panel()).getByRole("checkbox", { name: "Italic (not in this font)" }),
    ).toHaveProperty("disabled", true);
    expect(
      within(within(panel()).getByRole("combobox", { name: "Weight" }))
        .getAllByRole("option")
        .map((option) => option.textContent),
    ).toEqual(["Regular"]);

    const size = within(panel()).getByRole("spinbutton", { name: "Size (pixels)" });
    fireEvent.change(size, { target: { value: "5000" } });
    fireEvent.keyDown(size, { key: "Enter" });
    await waitFor(() => expect(textStyle(clipOf(store, "first"))?.fontSizePx).toBe(2_000));

    fireEvent.click(within(panel()).getByRole("checkbox", { name: "Outline" }));
    await waitFor(() =>
      expect(textStyle(clipOf(store, "first"))?.outline).toEqual({
        color: "#000000",
        widthPx: 4,
      }),
    );
    fireEvent.click(within(panel()).getByRole("checkbox", { name: "Background box" }));
    await waitFor(() => expect(textStyle(clipOf(store, "first"))?.box).not.toBeNull());
    // Colour changes settle first; the box keeps its transparency.
    fireEvent.change(within(panel()).getByLabelText("Box colour"), {
      target: { value: "#ff0000" },
    });
    fireEvent.change(within(panel()).getByLabelText("Box colour"), {
      target: { value: "#00ff00" },
    });
    await waitFor(() =>
      expect(textStyle(clipOf(store, "first"))?.box?.color).toBe("rgba(0, 255, 0, 0.6)"),
    );
    fireEvent.change(within(panel()).getByRole("combobox", { name: "Alignment" }), {
      target: { value: "left" },
    });
    await waitFor(() => expect(textStyle(clipOf(store, "first"))?.align).toBe("left"));
    expect(sent(client).map((command) => command.type)).toEqual([
      "update_text",
      "update_text",
      "update_text",
      "update_text",
      "update_text",
      "update_text",
      "update_text",
    ]);
  });

  it("applies Title Presets, and saves a look as a preset for every project", async () => {
    const { client, store } = await open(lesson(true));
    act(() => store.setSelection([{ trackId: "titles", clipId: "first" }]));
    fireEvent.click(within(panel()).getByRole("button", { name: "Big title" }));
    await waitFor(() =>
      expect(clipOf(store, "first")?.animation).toEqual(TITLE_PRESETS[0]?.animation),
    );
    expect(
      within(within(panel()).getByRole("list", { name: "Title presets" }))
        .getAllByRole("button")
        .map((button) => button.textContent),
    ).toEqual(TITLE_PRESETS.map((preset) => preset.name));

    const name = within(panel()).getByRole("textbox", { name: "Preset name" });
    fireEvent.change(name, { target: { value: "Chapter look" } });
    fireEvent.click(within(panel()).getByRole("button", { name: "Save this look" }));
    expect(
      within(panel()).getByText("Saved Chapter look. It is available in every project."),
    ).toBeTruthy();
    const stored = JSON.parse(localStorage.getItem("opencut.customTitlePresets") ?? "[]") as {
      name: string;
    }[];
    expect(stored.map((preset) => preset.name)).toEqual(["Chapter look"]);

    // Apply it to the other text: its style and animation, in one edit.
    act(() => store.setSelection([{ trackId: "titles", clipId: "second" }]));
    fireEvent.click(
      within(within(panel()).getByRole("list", { name: "Your presets" })).getByRole("button", {
        name: "Chapter look",
      }),
    );
    await waitFor(() =>
      expect(clipOf(store, "second")?.animation).toEqual(TITLE_PRESETS[0]?.animation),
    );
    expect(sent(client).at(-1)).toMatchObject({
      type: "style_text_overlays",
      targets: [{ trackId: "titles", clipId: "second" }],
      textStyle: textStyle(clipOf(store, "first")),
    });
    expect(textStyle(clipOf(store, "second"))).toEqual(textStyle(clipOf(store, "first")));
    fireEvent.click(within(panel()).getByRole("button", { name: "Delete preset Chapter look" }));
    expect(localStorage.getItem("opencut.customTitlePresets")).toBe("[]");
  });

  it("copies the style to chosen texts in one edit", async () => {
    const { client, store } = await open(lesson(true));
    act(() => store.setSelection([{ trackId: "titles", clipId: "first" }]));
    fireEvent.change(within(panel()).getByRole("combobox", { name: "Font" }), {
      target: { value: "lora" },
    });
    await waitFor(() => expect(textStyle(clipOf(store, "first"))?.fontId).toBe("lora"));
    const copy = within(panel()).getByRole("group", { name: "Copy this style to other text" });
    fireEvent.click(within(copy).getByRole("checkbox", { name: "“Halves” at 00:03.000" }));
    fireEvent.click(within(panel()).getByRole("button", { name: "Copy style to 1 text" }));
    await waitFor(() => expect(textStyle(clipOf(store, "second"))?.fontId).toBe("lora"));
    expect(clipOf(store, "second")?.generatedContent).toMatchObject({ text: "Halves" });
    // One command, so one undo step.
    expect(sent(client).map((command) => command.type)).toEqual([
      "update_text",
      "style_text_overlays",
    ]);
  });
});
