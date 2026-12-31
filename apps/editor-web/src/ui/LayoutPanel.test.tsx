// @vitest-environment jsdom
import type { ProjectSnapshotV1 } from "@opencut/contracts";
import { MEDIA_FIXTURES, ProjectBuilder } from "@opencut/test-fixtures";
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
import { showTool } from "../test-support/inspector.js";

afterEach(() => {
  cleanup();
});

const STYLE = {
  fontFamily: "sans-serif",
  fontSizePx: 40,
  color: "#fff",
  backgroundColor: null,
  align: "center" as const,
};

function lesson(): ProjectSnapshotV1 {
  const builder = new ProjectBuilder("layout-panel").named("Fractions");
  const slides = builder.withAsset(MEDIA_FIXTURES.youtubeImage, {
    id: "slides-asset",
    sourceUri: "file:///lessons/slides.png",
  });
  const presenter = builder.withAsset(MEDIA_FIXTURES.youtubeImage, {
    id: "presenter-asset",
    sourceUri: "file:///lessons/presenter.png",
  });
  builder.withTrack("video", { id: "v1" });
  builder.withTrack("video", { id: "v2" });
  builder.withTrack("caption", { id: "c1" });
  builder.withClip("v1", slides.id, { id: "slides" });
  builder.withClip("v2", presenter.id, { id: "presenter" });
  builder.withClip("c1", null, {
    id: "caption",
    timelineDurationUs: 1_000_000,
    generatedContent: { type: "caption", text: "Halves", style: STYLE },
  });
  return builder.build() as ProjectSnapshotV1;
}

async function open() {
  const snapshot = lesson();
  const client = new FakeServiceClient(snapshot);
  client.applyEdits = true;
  const store = createEditorStore({
    client,
    connectEvents: createEventRecorder().connectEvents,
    createId: sequentialIds("l"),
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
  await screen.findByRole("heading", { level: 2, name: snapshot.name });
  showTool("Layout");
  return { client, store, snapshot };
}

const panel = () => screen.getByRole("region", { name: "Versions and layout" });

describe("versions and layout", () => {
  it("makes a vertical version, keeps the original editable, and switches between them", async () => {
    const { client, store, snapshot } = await open();
    const mainId = snapshot.activeVariantId;
    expect(within(panel()).getByTestId(`variant-${mainId}`).textContent).toBe(
      "Main (horizontal 16:9, YouTube). Editing this version.",
    );
    const form = within(panel()).getByRole("form", { name: "Make a new version" });
    fireEvent.change(within(form).getByLabelText("Name of the new 9:16 version"), {
      target: { value: "TikTok cut" },
    });
    fireEvent.click(within(form).getByRole("button", { name: "Make vertical version" }));
    await waitFor(() =>
      expect(store.getState().project.snapshot?.activeVariantId).not.toBe(mainId),
    );
    const verticalId = store.getState().project.snapshot?.activeVariantId ?? "";
    expect(client.callsTo("applyCommand").at(-1)?.args[1]).toMatchObject({
      command: {
        type: "create_variant",
        sourceVariantId: mainId,
        aspectRatio: "9:16",
        name: "TikTok cut",
      },
    });
    expect(within(panel()).getByTestId(`variant-${verticalId}`).textContent).toBe(
      "TikTok cut (vertical 9:16, TikTok), made from Main. Editing this version.",
    );
    expect(screen.getByRole("region", { name: "Preview" }).getAttribute("data-aspect-ratio")).toBe(
      "9:16",
    );

    fireEvent.click(within(panel()).getByRole("button", { name: "Edit Main" }));
    await waitFor(() => expect(store.getState().project.snapshot?.activeVariantId).toBe(mainId));
    expect(store.getState().project.snapshot?.variants[mainId]).toEqual(snapshot.variants[mainId]);
  });

  it("applies a vertical split layout to the chosen clips in one edit", async () => {
    const { client, store, snapshot } = await open();
    fireEvent.click(within(panel()).getByRole("button", { name: "Make vertical version" }));
    await waitFor(() =>
      expect(store.getState().project.snapshot?.activeVariantId).not.toBe(snapshot.activeVariantId),
    );
    const form = within(panel()).getByRole("form", { name: "Apply a layout" });
    fireEvent.change(within(form).getByLabelText("Layout template"), {
      target: { value: "tiktok_split" },
    });
    expect(within(form).getByTestId("layout-description").textContent).toMatch(/top half/);
    expect(
      [...within(form).getByLabelText("Main video").querySelectorAll("option")].map(
        (option) => option.textContent,
      ),
    ).toEqual(["slides.png (Video 1)", "presenter.png (Video 2)"]);
    fireEvent.change(within(form).getByLabelText("Presenter video"), {
      target: { value: "presenter" },
    });
    const before = client.callsTo("applyCommand").length;
    fireEvent.click(within(form).getByRole("button", { name: "Apply layout" }));
    await waitFor(() => expect(client.callsTo("applyCommand")).toHaveLength(before + 1));
    const command = (
      client.callsTo("applyCommand").at(-1)?.args[1] as {
        command: { type: string; clipIds: string[]; transforms: Record<string, { y: number }> };
      }
    ).command;
    expect(command.type).toBe("apply_layout_template");
    expect(command.clipIds).toEqual(["slides", "presenter", "caption"]);
    expect([command.transforms["slides"]?.y, command.transforms["presenter"]?.y]).toEqual([
      -0.25, 0.25,
    ]);
  });

  it("changes the canvas without changing timing", async () => {
    const { store, snapshot } = await open();
    fireEvent.click(within(panel()).getByLabelText("vertical 9:16, TikTok"));
    await waitFor(() =>
      expect(
        store.getState().project.snapshot?.variants[snapshot.activeVariantId]?.aspectRatio,
      ).toBe("9:16"),
    );
    const after = store.getState().project.snapshot?.variants[snapshot.activeVariantId];
    expect(after?.tracks).toEqual(snapshot.variants[snapshot.activeVariantId]?.tracks);
    expect(after?.durationUs).toBe(snapshot.variants[snapshot.activeVariantId]?.durationUs);
  });
});

describe("safe zones and reframing", () => {
  it("shows the YouTube safe zone, then TikTok's for a vertical version", async () => {
    await open();
    expect(screen.getByTestId("safe-zone").getAttribute("data-preset")).toBe("youtube");
    expect(screen.getByTestId("safe-zone-description").textContent).toMatch(
      /covered by YouTube: player controls/,
    );
    fireEvent.click(within(panel()).getByRole("button", { name: "Make vertical version" }));
    await waitFor(() =>
      expect(screen.getByTestId("safe-zone").getAttribute("data-preset")).toBe("tiktok"),
    );
    expect(screen.getByTestId("safe-zone").textContent).toBe(
      "Top barLike, comment, and share buttonsCaption, name, and sound",
    );
    fireEvent.click(screen.getByLabelText("Show TikTok safe zone"));
    expect(screen.queryByTestId("safe-zone")).toBeNull();
  });

  it("makes a square Instagram version with the Instagram safe zone", async () => {
    const { client, store, snapshot } = await open();
    const form = within(panel()).getByRole("form", { name: "Make a new version" });
    fireEvent.change(within(form).getByLabelText("Shape of the new version"), {
      target: { value: "1:1" },
    });
    expect(within(form).getByPlaceholderText("Instagram square")).toBeTruthy();
    fireEvent.click(within(form).getByRole("button", { name: "Make square version" }));
    await waitFor(() =>
      expect(store.getState().project.snapshot?.activeVariantId).not.toBe(snapshot.activeVariantId),
    );
    expect(client.callsTo("applyCommand").at(-1)?.args[1]).toMatchObject({
      command: { type: "create_variant", aspectRatio: "1:1", name: "Instagram square" },
    });
    expect(screen.getByRole("region", { name: "Preview" }).getAttribute("data-aspect-ratio")).toBe(
      "1:1",
    );
    // The picker goes back to the default: the first shape other than the new version's.
    expect(
      (within(panel()).getByLabelText("Shape of the new version") as HTMLSelectElement).value,
    ).toBe("16:9");
    expect(screen.getByTestId("safe-zone").getAttribute("data-preset")).toBe("instagram");
    expect(screen.getByTestId("safe-zone-description").textContent).toBe(
      "Instagram feed safe zone: some screens cut off the edges. Keep important content inside the dashed box.",
    );
  });

  it("follows the designated subject and flags the ranges that need adjustment", async () => {
    const { client, store } = await open();
    fireEvent.click(within(panel()).getByRole("button", { name: "Make vertical version" }));
    await waitFor(() =>
      expect(screen.getByTestId("safe-zone").getAttribute("data-preset")).toBe("tiktok"),
    );
    client.trackingSamples = [
      { sourceUs: 0, point: { x: 0.7, y: 0.4 } },
      { sourceUs: 1_000_000, point: null },
      { sourceUs: 2_000_000, point: { x: 0.7, y: 0.4 } },
    ];
    act(() => store.setPlayhead(500_000));
    const form = within(panel()).getByRole("form", { name: "Designate the subject" });
    fireEvent.change(within(form).getByLabelText("Subject across (%)"), {
      target: { value: "70" },
    });
    fireEvent.click(within(form).getByRole("button", { name: "Follow subject" }));
    await waitFor(() => expect(client.callsTo("reframeClip")).toHaveLength(1));
    expect(client.callsTo("reframeClip")[0]?.args[1]).toMatchObject({
      clipId: "slides",
      subject: { x: 0.7, y: 0.4 },
      designatedAtSourceUs: 500_000,
    });
    const flags = await within(panel()).findByRole("list", { name: "Ranges that need adjustment" });
    expect(flags.textContent).toMatch(/^00:01.000 to 00:02.000: the subject was lost/);
    expect(screen.getByTestId("edit-announcement").textContent).toBe(
      "Reframed, with 1 range flagged for adjustment. You can undo it.",
    );
    const crop = store
      .getState()
      .project.snapshot?.variants[
        store.getState().project.snapshot!.activeVariantId
      ]?.tracks.flatMap((track) => track.clips)
      .find((clip) => clip.id === "slides")?.transform;
    expect(
      (crop?.cropLeft ?? 0) + (1 - (crop?.cropLeft ?? 0) - (crop?.cropRight ?? 0)) / 2,
    ).toBeCloseTo(0.7, 4);

    const marker = screen.getByRole("button", { name: /^Needs adjustment, .*subject lost$/ });
    fireEvent.click(marker);
    expect(store.getState().playheadUs).toBe(1_000_000);
    await waitFor(() =>
      expect(screen.getByTestId("reframe-flag").textContent).toBe(
        "Needs adjustment here: the subject was lost (00:01.000 to 00:02.000).",
      ),
    );
  });
});
