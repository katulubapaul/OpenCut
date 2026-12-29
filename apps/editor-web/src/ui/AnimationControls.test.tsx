// @vitest-environment jsdom
import type { ClipV1, EditCommandV1, ProjectSnapshotV1 } from "@opencut/contracts";
import { ProjectBuilder } from "@opencut/test-fixtures/builders";
import { MEDIA_FIXTURES } from "@opencut/test-fixtures/media";
import { BASE_TEXT_STYLE } from "@opencut/timeline-core";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import { createCoreCommandRegistry } from "../commands/core-commands.js";
import { createEditorStore } from "../store/editor-store.js";
import { FakeServiceClient, sequentialIds } from "../test-support/fake-service.js";
import { fakePreviewEnvironment } from "../test-support/fake-preview.js";
import { showTool } from "../test-support/inspector.js";
import { installPointerEvents } from "../test-support/pointer-events.js";
import { App } from "./App.js";

installPointerEvents();

afterEach(() => {
  cleanup();
});

/** A 6 s video; a title 1-4 s and a logo 0-6 s on graphics Tracks. */
function lesson(): ProjectSnapshotV1 {
  const builder = new ProjectBuilder("animation").named("Lesson");
  builder.withAsset(MEDIA_FIXTURES.youtubeImage, {
    id: "lecture",
    kind: "video",
    sourceUri: "file:///media/lecture.mp4",
    probe: { ...MEDIA_FIXTURES.youtubeImage.expectedProbe, durationUs: 6_000_000 },
  });
  builder.withAsset(MEDIA_FIXTURES.youtubeImage, {
    id: "logo",
    sourceUri: "file:///media/logo.png",
    probe: { ...MEDIA_FIXTURES.youtubeImage.expectedProbe, durationUs: 60_000_000 },
  });
  builder.withTrack("video", { id: "video-1" });
  builder.withTrack("graphic", { id: "g", order: 3 });
  builder.withTrack("graphic", { id: "logos", order: 4 });
  builder.withClip("video-1", "lecture", {
    id: "shot",
    timelineStartUs: 0,
    timelineDurationUs: 6_000_000,
    sourceStartUs: 0,
    sourceDurationUs: 6_000_000,
  });
  builder.withClip("g", null, {
    id: "title",
    timelineStartUs: 1_000_000,
    timelineDurationUs: 3_000_000,
    generatedContent: {
      type: "text",
      text: "Fractions",
      style: {
        fontFamily: "sans-serif",
        fontSizePx: 40,
        color: "#fff",
        backgroundColor: null,
        align: "center",
      },
      textStyle: BASE_TEXT_STYLE,
    },
  } as Partial<ClipV1>);
  builder.withClip("logos", "logo", {
    id: "logo-clip",
    timelineStartUs: 0,
    timelineDurationUs: 6_000_000,
    sourceStartUs: 0,
    sourceDurationUs: 6_000_000,
  });
  return builder.build();
}

async function open() {
  const snapshot = lesson();
  const client = new FakeServiceClient(snapshot);
  client.applyEdits = true;
  const store = createEditorStore({ client, createId: sequentialIds("new") });
  const fake = fakePreviewEnvironment();
  render(
    <App
      store={store}
      registry={createCoreCommandRegistry()}
      isApple={false}
      keyboardTarget={window}
      previewEnvironment={fake.environment}
    />,
  );
  await act(() => store.openProject(snapshot.projectId));
  await screen.findByRole("heading", { level: 2, name: snapshot.name });
  return { client, store, fake };
}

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

const controls = () => within(screen.getByTestId("animation-controls"));

describe("animation controls", () => {
  it("sets In, Out, and Emphasis with their lengths and Easing, each one edit", async () => {
    const { client, store } = await open();
    act(() => store.setSelection([{ trackId: "g", clipId: "title" }]));
    showTool("Text");
    fireEvent.change(controls().getByRole("combobox", { name: "In animation" }), {
      target: { value: "letters_rise" },
    });
    await waitFor(() =>
      expect(clipOf(store, "title")?.animation?.in).toEqual({
        preset: "letters_rise",
        durationUs: 500_000,
        easing: "linear",
      }),
    );
    const inLength = controls().getByRole("spinbutton", { name: "In length (seconds)" });
    fireEvent.change(inLength, { target: { value: "1.2" } });
    fireEvent.blur(inLength);
    await waitFor(() => expect(clipOf(store, "title")?.animation?.in?.durationUs).toBe(1_200_000));
    fireEvent.change(controls().getByRole("combobox", { name: "Out animation" }), {
      target: { value: "slide_up" },
    });
    fireEvent.change(controls().getByRole("combobox", { name: "Out easing" }), {
      target: { value: "back" },
    });
    await waitFor(() =>
      expect(clipOf(store, "title")?.animation?.out).toMatchObject({
        preset: "slide_up",
        easing: "back",
      }),
    );
    fireEvent.change(
      controls().getByRole("combobox", { name: "Emphasis (loops between In and Out)" }),
      { target: { value: "pulse" } },
    );
    const speed = controls().getByRole("spinbutton", { name: "Speed (seconds per loop)" });
    fireEvent.change(speed, { target: { value: "0.5" } });
    fireEvent.blur(speed);
    await waitFor(() =>
      expect(clipOf(store, "title")?.animation?.emphasis).toEqual({
        preset: "pulse",
        periodUs: 500_000,
        strength: 0.6,
      }),
    );
    expect(sent(client).every((command) => command.type === "set_clip_animation")).toBe(true);
    // The Timeline describes the animation.
    expect(
      screen.getByRole("button", { name: /^Fractions, graphic clip/ }).getAttribute("aria-label"),
    ).toContain("in: Letters rise, out: Slide up, emphasis: Pulse");
    // Removing everything stores no animation.
    for (const name of ["In animation", "Out animation", "Emphasis (loops between In and Out)"]) {
      fireEvent.change(controls().getByRole("combobox", { name }), { target: { value: "" } });
    }
    await waitFor(() => expect(clipOf(store, "title")?.animation).toBeNull());
  });

  it("offers letter reveals only for text", async () => {
    const { store } = await open();
    act(() => store.setSelection([{ trackId: "logos", clipId: "logo-clip" }]));
    showTool("Layout");
    const options = controls()
      .getAllByRole("option")
      .map((option) => option.textContent);
    expect(options).not.toContain("Typewriter");
    expect(options).toContain("Pop");
  });

  it("adds Keyframes at the playhead with the current value, lists and edits them, and marks them", async () => {
    const { store } = await open();
    act(() => store.setSelection([{ trackId: "g", clipId: "title" }]));
    showTool("Text");
    // Outside the Clip: no Keyframe can be added there.
    expect(controls().getByRole("button", { name: "Add keyframe at playhead" })).toHaveProperty(
      "disabled",
      true,
    );
    act(() => store.setPlayhead(1_500_000));
    fireEvent.click(controls().getByRole("button", { name: "Add keyframe at playhead" }));
    await waitFor(() =>
      expect(clipOf(store, "title")?.animation?.keyframes).toEqual([
        { atUs: 500_000, property: "x", value: 0, easing: "ease_in_out" },
        { atUs: 500_000, property: "y", value: 0, easing: "ease_in_out" },
      ]),
    );
    fireEvent.change(controls().getByRole("combobox", { name: "Keyframe for" }), {
      target: { value: "rotation" },
    });
    act(() => store.setPlayhead(3_000_000));
    fireEvent.click(controls().getByRole("button", { name: "Add keyframe at playhead" }));
    await waitFor(() => expect(clipOf(store, "title")?.animation?.keyframes).toHaveLength(3));
    expect(screen.getAllByTestId("keyframe-marker")).toHaveLength(3);

    // Move a Keyframe in time, change its Easing, go to it, and delete it.
    const time = controls().getByRole("spinbutton", {
      name: "Time of Rotation at 00:02.000 (seconds into the clip)",
    });
    fireEvent.change(time, { target: { value: "2.5" } });
    fireEvent.blur(time);
    await waitFor(() =>
      expect(clipOf(store, "title")?.animation?.keyframes.at(-1)).toMatchObject({
        property: "rotation",
        atUs: 2_500_000,
      }),
    );
    fireEvent.change(
      controls().getByRole("combobox", { name: "Easing after Rotation at 00:02.500" }),
      { target: { value: "bounce" } },
    );
    await waitFor(() =>
      expect(clipOf(store, "title")?.animation?.keyframes.at(-1)?.easing).toBe("bounce"),
    );
    fireEvent.click(controls().getByRole("button", { name: "Rotation at 00:02.500" }));
    expect(store.getState().playheadUs).toBe(3_500_000);
    fireEvent.click(controls().getByRole("button", { name: "Delete Rotation at 00:02.500" }));
    await waitFor(() => expect(clipOf(store, "title")?.animation?.keyframes).toHaveLength(2));
  });

  it("moving a keyframed overlay in the Preview sets a Keyframe at the playhead", async () => {
    const { client, store } = await open();
    act(() => store.setSelection([{ trackId: "g", clipId: "title" }]));
    showTool("Text");
    act(() => store.setPlayhead(1_000_000));
    fireEvent.click(controls().getByRole("button", { name: "Add keyframe at playhead" }));
    await waitFor(() => expect(clipOf(store, "title")?.animation?.keyframes).toHaveLength(2));
    act(() => store.setPlayhead(3_000_000));
    const across = within(screen.getByTestId("placement-fields")).getByRole("spinbutton", {
      name: "Across (pixels from centre)",
    });
    fireEvent.change(across, { target: { value: "384" } });
    fireEvent.blur(across);
    await waitFor(() =>
      expect(clipOf(store, "title")?.animation?.keyframes).toContainEqual({
        atUs: 2_000_000,
        property: "x",
        value: 0.2,
        easing: "ease_in_out",
      }),
    );
    // The Clip's own transform is unchanged: x is keyframed.
    expect(clipOf(store, "title")?.transform).toBeNull();
    expect(sent(client).at(-1)?.type).toBe("set_clip_animation");
  });

  it("plays the animation in the Preview without moving the playhead", async () => {
    const { store, fake } = await open();
    act(() => store.setSelection([{ trackId: "g", clipId: "title" }]));
    showTool("Text");
    act(() => store.setPlayhead(5_000_000));
    fireEvent.click(controls().getByRole("button", { name: "Play animation" }));
    expect(store.getState().animationPreview).toMatchObject({
      startUs: 1_000_000,
      endUs: 4_000_000,
    });
    expect(controls().getByRole("button", { name: "Stop" })).toBeTruthy();
    // The Preview plays from the Clip's start; the playhead stays.
    act(() => fake.tick(0));
    act(() => fake.tick(1_500_000));
    expect(store.getState().playheadUs).toBe(5_000_000);
    expect(fake.syncs.some((sync) => sync.playing && sync.timeUs >= 1_000_000)).toBe(true);
    // Past the Clip's end it stops by itself.
    act(() => fake.tick(2_000_000));
    expect(store.getState().animationPreview).toBeNull();
    expect(store.getState().playheadUs).toBe(5_000_000);
    expect(controls().getByRole("button", { name: "Play animation" })).toBeTruthy();
  });
});
