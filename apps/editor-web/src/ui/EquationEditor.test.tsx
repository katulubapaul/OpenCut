// @vitest-environment jsdom
import type { ProjectSnapshotV1, SourceAssetV1 } from "@opencut/contracts";
import { ProjectBuilder } from "@opencut/test-fixtures/builders";
import { MEDIA_FIXTURES } from "@opencut/test-fixtures/media";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import { ServiceError } from "../api/errors.js";
import { createCoreCommandRegistry } from "../commands/core-commands.js";
import { activeVariant, createEditorStore } from "../store/editor-store.js";
import { fakePreviewEnvironment } from "../test-support/fake-preview.js";
import { FakeServiceClient, sequentialIds } from "../test-support/fake-service.js";
import { showTool } from "../test-support/inspector.js";
import { App } from "./App.js";

afterEach(() => {
  cleanup();
});

const S = 1_000_000;

/** A picture of an equation, 1200 x 300 px (6.25 em wide at 192 px per em). */
const picture = (id: string): SourceAssetV1 => ({
  id,
  kind: "image",
  sourceUri: `file:///data/projects/p/equations/Equation%20${id}.png`,
  fingerprint: id.padEnd(64, "0"),
  probe: {
    format: "png_pipe",
    durationUs: 5 * S,
    sizeBytes: 1,
    streams: [
      { ...MEDIA_FIXTURES.youtubeImage.expectedProbe.streams[0]!, width: 1200, height: 300 },
    ],
  },
  proxy: null,
  availability: "available",
});

function lesson(): ProjectSnapshotV1 {
  const builder = new ProjectBuilder("maths").named("Maths");
  builder.withAsset(MEDIA_FIXTURES.youtubeImage, {
    id: "rec",
    kind: "video",
    probe: { ...MEDIA_FIXTURES.youtubeImage.expectedProbe, durationUs: 20 * S },
  });
  builder.withTrack("video", { id: "v" });
  builder.withClip("v", "rec", {
    id: "lesson",
    timelineStartUs: 0,
    timelineDurationUs: 20 * S,
    sourceStartUs: 0,
    sourceDurationUs: 20 * S,
  });
  return builder.build();
}

async function open() {
  const snapshot = lesson();
  const client = new FakeServiceClient(snapshot);
  client.applyEdits = true;
  const store = createEditorStore({ client, createId: sequentialIds("e") });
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

const equations = (store: ReturnType<typeof createEditorStore>) =>
  activeVariant(store.getState().project.snapshot)!
    .tracks.flatMap((track) => track.clips)
    .filter((clip) => clip.equation !== undefined);

describe("maths equations", () => {
  it("adds an equation at the playhead at heading size, then edits it in place", async () => {
    const { client, store } = await open();
    client.equationAssets = [picture("eq1"), picture("eq2")];
    act(() => store.setPlayhead(3 * S));
    const group = () => screen.getByRole("group", { name: /^(Maths equation|Equation)$/ });
    fireEvent.click(within(group()).getByRole("button", { name: "Quadratic formula" }));
    fireEvent.change(within(group()).getByLabelText("Colour"), { target: { value: "#ffcc00" } });
    fireEvent.click(within(group()).getByRole("button", { name: "Add equation at playhead" }));
    await waitFor(() => expect(equations(store)).toHaveLength(1));
    expect(store.getState().editAnnouncement).toMatch(/^Added the equation at the playhead\./);
    expect(client.callsTo("renderEquation")[0]?.args.slice(1)).toEqual([
      "x = \\frac{-b \\pm \\sqrt{b^2 - 4ac}}{2a}",
      "#ffcc00",
    ]);
    // 1200 px at 192 px per em is shown 600 px wide on the 1920 canvas: the contain fit is
    // 1.6, so the scale is 600 / (1200 x 1.6).
    expect(equations(store)[0]).toMatchObject({
      assetId: "eq1",
      timelineStartUs: 3 * S,
      timelineDurationUs: 5 * S,
      transform: { x: 0, y: 0, scale: 0.3125 },
      equation: { color: "#ffcc00" },
    });

    // It is selected: changing it makes a new picture for the same clip.
    const latex = within(group()).getByLabelText("LaTeX");
    fireEvent.change(latex, { target: { value: "x^2 = 4" } });
    fireEvent.click(within(group()).getByRole("button", { name: "Update equation" }));
    await waitFor(() => expect(equations(store)[0]?.assetId).toBe("eq2"));
    expect(equations(store)).toHaveLength(1);
    expect(equations(store)[0]).toMatchObject({
      timelineStartUs: 3 * S,
      equation: { latex: "x^2 = 4", color: "#ffcc00" },
    });
  });

  it("shows the mistake in LaTeX that is wrong", async () => {
    const { client } = await open();
    client.equationAssets = [
      new ServiceError(
        {
          code: "EQUATION_INVALID",
          message: "The equation has a mistake: Missing close brace.",
          details: null,
          currentRevision: null,
        },
        422,
      ),
    ];
    const group = screen.getByRole("group", { name: "Maths equation" });
    fireEvent.change(within(group).getByLabelText("LaTeX"), { target: { value: "\\frac{1}{" } });
    fireEvent.click(within(group).getByRole("button", { name: "Add equation at playhead" }));
    expect((await within(group).findByRole("alert")).textContent).toBe(
      "The equation has a mistake: Missing close brace.",
    );
  });
});
