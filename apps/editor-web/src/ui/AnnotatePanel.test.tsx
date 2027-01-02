// @vitest-environment jsdom
import type { ClipV1, ProjectSnapshotV1 } from "@opencut/contracts";
import { MEDIA_FIXTURES, ProjectBuilder } from "@opencut/test-fixtures";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import { createCoreCommandRegistry } from "../commands/core-commands.js";
import { activeVariant, createEditorStore } from "../store/editor-store.js";
import { FakeServiceClient, sequentialIds } from "../test-support/fake-service.js";
import { fakePreviewEnvironment } from "../test-support/fake-preview.js";
import { showTool } from "../test-support/inspector.js";
import { installPointerEvents } from "../test-support/pointer-events.js";
import { App } from "./App.js";

installPointerEvents();

afterEach(() => {
  cleanup();
});

function lesson(): ProjectSnapshotV1 {
  const builder = new ProjectBuilder("annotate").named("Tutorial");
  const probe = MEDIA_FIXTURES.youtubeImage.expectedProbe;
  builder.withAsset(MEDIA_FIXTURES.youtubeImage, {
    id: "screen",
    kind: "video",
    sourceUri: "file:///media/screen.webm",
    probe: {
      ...probe,
      durationUs: 10_000_000,
      streams: [{ ...probe.streams[0]!, kind: "video", durationUs: 10_000_000 }],
    },
  });
  builder.withTrack("video", { id: "v1", order: 0 });
  builder.withClip("v1", "screen", {
    id: "rec",
    timelineStartUs: 0,
    timelineDurationUs: 10_000_000,
    sourceStartUs: 0,
    sourceDurationUs: 10_000_000,
  } as Partial<ClipV1>);
  return builder.build() as ProjectSnapshotV1;
}

async function open() {
  const snapshot = lesson();
  const client = new FakeServiceClient(snapshot);
  client.applyEdits = true;
  const store = createEditorStore({ client, createId: sequentialIds("n") });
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
  showTool("Annotate");
  return { client, store };
}

const panel = () => screen.getByRole("region", { name: "Annotate" });

function annotations(store: ReturnType<typeof createEditorStore>) {
  return activeVariant(store.getState().project.snapshot)!.tracks.flatMap((track) =>
    track.clips.flatMap((clip) =>
      clip.generatedContent?.type === "annotation"
        ? [{ clip, content: clip.generatedContent }]
        : [],
    ),
  );
}

const add = (name: string) =>
  fireEvent.click(
    within(within(panel()).getByRole("group", { name: "Add at the playhead" })).getByRole(
      "button",
      { name },
    ),
  );

describe("annotations", () => {
  it("adds each kind at the playhead, numbering steps in order", async () => {
    const { store } = await open();
    act(() => store.setPlayhead(1_000_000));
    for (const name of ["Arrow", "Box", "Circle", "Highlight", "Spotlight", "Step number"]) {
      add(name);
      await waitFor(() =>
        expect(
          within(panel()).getByRole("group", {
            name: /^(Arrow|Box|Circle|Highlight|Spotlight|Step)$/,
          }),
        ).toBeTruthy(),
      );
    }
    add("Step number");
    await waitFor(() => expect(annotations(store)).toHaveLength(7));
    expect(annotations(store).map(({ content }) => content.shape)).toEqual([
      "arrow",
      "box",
      "circle",
      "highlight",
      "spotlight",
      "step",
      "step",
    ]);
    expect(
      annotations(store)
        .map(({ content }) => content.label)
        .slice(5),
    ).toEqual(["1", "2"]);
    expect(annotations(store)[0]?.clip).toMatchObject({
      timelineStartUs: 1_000_000,
      timelineDurationUs: 3_000_000,
    });
  });

  it("changes the colour, line, number and fades of the selected one", async () => {
    const { store } = await open();
    add("Arrow");
    const editor = await within(panel()).findByRole("group", { name: "Arrow" });
    fireEvent.click(within(editor).getByRole("button", { name: "Blue" }));
    await waitFor(() => expect(annotations(store)[0]?.content.color).toBe("#3d5afe"));
    const width = within(editor).getByLabelText("Line width (pixels)");
    fireEvent.change(width, { target: { value: "14" } });
    fireEvent.blur(width);
    await waitFor(() => expect(annotations(store)[0]?.content.strokeWidthPx).toBe(14));
    fireEvent.click(within(editor).getByLabelText("Fade in"));
    await waitFor(() =>
      expect(annotations(store)[0]?.clip.animation?.in).toEqual({
        preset: "fade",
        durationUs: 300_000,
        easing: "ease_out",
      }),
    );
    expect(annotations(store)[0]?.clip.animation?.out).toBeNull();

    add("Step number");
    const step = await within(panel()).findByRole("group", { name: "Step" });
    const label = within(step).getByLabelText("Number or letter");
    fireEvent.change(label, { target: { value: "B" } });
    fireEvent.blur(label);
    await waitFor(() => expect(annotations(store)[1]?.content.label).toBe("B"));
    expect(within(step).queryByLabelText("Line width (pixels)")).toBeNull();
  });

  it("drags the tip of an arrow, and a whole box, on the paused Preview", async () => {
    const { store } = await open();
    act(() => store.setPlayhead(500_000));
    add("Arrow");
    const tip = await screen.findByTestId("annotation-handle-end");
    const layer = tip.closest(".annotation-handles") as HTMLElement;
    Object.defineProperty(layer, "getBoundingClientRect", {
      value: () => ({ left: 0, top: 0, width: 800, height: 450, right: 800, bottom: 450 }),
    });
    // The tip is at (0.48, 0.52): 384, 234. Drag it 80 px right and 45 px down.
    fireEvent.pointerDown(tip, { clientX: 384, clientY: 234, pointerId: 1 });
    fireEvent.pointerMove(tip, { clientX: 464, clientY: 279, pointerId: 1 });
    fireEvent.pointerUp(tip, { clientX: 464, clientY: 279, pointerId: 1 });
    await waitFor(() =>
      expect(annotations(store)[0]?.content).toMatchObject({
        x1: 0.3,
        y1: 0.7,
        x2: 0.58,
        y2: 0.62,
      }),
    );

    add("Box");
    const body = await screen.findByTestId("annotation-body");
    const bodyLayer = body.closest(".annotation-handles") as HTMLElement;
    if (bodyLayer !== layer) {
      Object.defineProperty(bodyLayer, "getBoundingClientRect", {
        value: () => ({ left: 0, top: 0, width: 800, height: 450, right: 800, bottom: 450 }),
      });
    }
    fireEvent.pointerDown(body, { clientX: 400, clientY: 225, pointerId: 2 });
    fireEvent.pointerMove(body, { clientX: 320, clientY: 225, pointerId: 2 });
    fireEvent.pointerUp(body, { clientX: 320, clientY: 225, pointerId: 2 });
    await waitFor(() =>
      expect(annotations(store)[1]?.content).toMatchObject({
        x1: 0.25,
        y1: 0.35,
        x2: 0.55,
        y2: 0.65,
      }),
    );
    // Outside the annotation's time there are no handles.
    act(() => store.setPlayhead(5_000_000));
    expect(screen.queryByTestId("annotation-body")).toBeNull();
  });

  it("shows a pressed shortcut as key caps, and a click briefly", async () => {
    const { store } = await open();
    act(() => store.setPlayhead(2_000_000));
    add("Keys");
    const editor = await within(panel()).findByRole("group", { name: "Keys" });
    expect(annotations(store)[0]).toMatchObject({
      clip: { timelineStartUs: 2_000_000, timelineDurationUs: 2_000_000 },
      content: { shape: "keys", label: "Ctrl + C", color: "#f5f5f5" },
    });
    expect(within(editor).queryByLabelText("Line width (pixels)")).toBeNull();

    // Pressing the keys fills them in, and the editor's own shortcuts do not run.
    const listen = within(editor).getByRole("button", { name: "Press the keys" });
    fireEvent.click(listen);
    expect(listen.getAttribute("aria-pressed")).toBe("true");
    fireEvent.keyDown(listen, { key: "Shift", shiftKey: true });
    expect(listen.textContent).toBe("Press the shortcut now…");
    // The right arrow would step the playhead; here it is a key of the shortcut.
    fireEvent.keyDown(listen, { key: "ArrowRight", shiftKey: true });
    await waitFor(() => expect(annotations(store)[0]?.content.label).toBe("Shift + →"));
    expect(store.getState().playheadUs).toBe(2_000_000);
    expect(listen.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(listen);
    fireEvent.keyDown(listen, { key: "k", ctrlKey: true, shiftKey: true });
    await waitFor(() => expect(annotations(store)[0]?.content.label).toBe("Ctrl + Shift + K"));
    expect((within(editor).getByLabelText("Keys") as HTMLInputElement).value).toBe(
      "Ctrl + Shift + K",
    );

    // Or they are typed.
    const keys = within(editor).getByLabelText("Keys");
    fireEvent.change(keys, { target: { value: "Alt + F4" } });
    fireEvent.blur(keys);
    await waitFor(() => expect(annotations(store)[0]?.content.label).toBe("Alt + F4"));
    expect(screen.getByRole("button", { name: /Keys: Alt \+ F4/ })).toBeTruthy();

    add("Click");
    await within(panel()).findByRole("group", { name: "Click" });
    expect(annotations(store)[1]).toMatchObject({
      clip: { timelineDurationUs: 1_000_000 },
      content: { shape: "click", color: "#ffeb3b", strokeWidthPx: 6 },
    });
  });

  it("adds a code callout and changes its code, language, highlight and look", async () => {
    const { store } = await open();
    add("Code");
    const editor = await within(panel()).findByRole("group", { name: "Code" });
    expect(annotations(store)[0]).toMatchObject({
      clip: { timelineDurationUs: 6_000_000 },
      content: {
        shape: "code",
        code: { language: "python", highlightLines: [3, 4], theme: "dark", lineNumbers: true },
      },
    });
    const code = within(editor).getByLabelText("Code") as HTMLTextAreaElement;
    fireEvent.change(code, { target: { value: "const a = 1;\nconsole.log(a);" } });
    fireEvent.blur(code);
    await waitFor(() =>
      expect(annotations(store)[0]?.content.code?.text).toBe("const a = 1;\nconsole.log(a);"),
    );
    fireEvent.change(within(editor).getByLabelText("Language"), {
      target: { value: "javascript" },
    });
    await waitFor(() => expect(annotations(store)[0]?.content.code?.language).toBe("javascript"));
    expect(screen.getByRole("button", { name: /Code \(JavaScript\)/ })).toBeTruthy();

    const lines = within(editor).getByLabelText("Highlight lines") as HTMLInputElement;
    fireEvent.change(lines, { target: { value: "2 1-1, 9" } });
    fireEvent.blur(lines);
    await waitFor(() =>
      expect(annotations(store)[0]?.content.code?.highlightLines).toEqual([1, 2, 9]),
    );
    expect(lines.value).toBe("1-2, 9");
    fireEvent.change(within(editor).getByLabelText("Theme"), { target: { value: "light" } });
    fireEvent.click(within(editor).getByLabelText("Line numbers"));
    await waitFor(() =>
      expect(annotations(store)[0]?.content.code).toMatchObject({
        theme: "light",
        lineNumbers: false,
      }),
    );

    // Tab indents inside the code, and 41 lines are refused with a reason.
    const before = code.value;
    code.setSelectionRange(0, 0);
    fireEvent.keyDown(code, { key: "Tab" });
    expect(code.value).toBe(`    ${before}`);
    // The cursor stays after the indent, so the next key goes there.
    expect([code.selectionStart, code.selectionEnd]).toEqual([4, 4]);
    fireEvent.change(code, { target: { value: "x\n".repeat(40) } });
    expect(within(editor).getByText(/up to 40 lines; this has 41/)).toBeTruthy();
    fireEvent.blur(code);
    expect(annotations(store)[0]?.content.code?.text).toBe(before);
  });

  it("puts a quiz card at the playhead, pausing the lesson, and edits its answers", async () => {
    const { store } = await open();
    act(() => store.setPlayhead(4_000_000));
    const cards = within(panel()).getByRole("group", { name: "Lesson cards" });
    fireEvent.click(within(cards).getByRole("button", { name: "Quiz" }));
    const editor = await within(panel()).findByRole("group", { name: "Quiz" });
    const clips = activeVariant(store.getState().project.snapshot)!.tracks[0]!.clips;
    // The recording was cut at 4 s and carries on after the 8 s card.
    expect(clips.map((clip) => [clip.timelineStartUs, clip.timelineDurationUs])).toEqual([
      [0, 4_000_000],
      [12_000_000, 6_000_000],
    ]);
    expect(annotations(store)[0]?.clip).toMatchObject({
      timelineStartUs: 4_000_000,
      timelineDurationUs: 8_000_000,
    });
    expect(store.getState().playheadUs).toBe(4_000_000);

    const question = within(editor).getByLabelText("Question");
    fireEvent.change(question, { target: { value: "Which is half?" } });
    fireEvent.blur(question);
    const answers = within(editor).getByLabelText("Answers");
    fireEvent.change(answers, { target: { value: "1/3\n 2/4 \n\n3/4" } });
    fireEvent.blur(answers);
    await waitFor(() =>
      expect(annotations(store)[0]?.content.card).toEqual({
        kind: "quiz",
        title: "Which is half?",
        items: ["1/3", "2/4", "3/4"],
        answer: 0,
      }),
    );
    fireEvent.change(within(editor).getByLabelText("Right answer"), { target: { value: "1" } });
    await waitFor(() => expect(annotations(store)[0]?.content.card?.answer).toBe(1));
    expect(screen.getByRole("button", { name: /^Quiz,/ })).toBeTruthy();
  });

  it("adds a lesson template: goals, the lesson, a recap and a quiz", async () => {
    const { store } = await open();
    const cards = within(panel()).getByRole("group", { name: "Lesson cards" });
    fireEvent.click(within(cards).getByRole("button", { name: "Lesson template" }));
    await waitFor(() => expect(annotations(store)).toHaveLength(3));
    expect(
      annotations(store)
        .map(({ clip, content }) => [content.card?.kind, clip.timelineStartUs])
        .sort((a, b) => Number(a[1]) - Number(b[1])),
    ).toEqual([
      ["list", 0],
      ["list", 16_000_000],
      ["quiz", 22_000_000],
    ]);
    expect(await within(panel()).findByRole("group", { name: "List card" })).toBeTruthy();
  });
});
