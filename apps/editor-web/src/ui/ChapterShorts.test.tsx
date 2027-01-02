// @vitest-environment jsdom
import type { ProjectSnapshotV1 } from "@opencut/contracts";
import { MEDIA_FIXTURES, ProjectBuilder } from "@opencut/test-fixtures";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import { createCoreCommandRegistry } from "../commands/core-commands.js";
import { createEditorStore } from "../store/editor-store.js";
import { fakePreviewEnvironment } from "../test-support/fake-preview.js";
import { FakeServiceClient, sequentialIds } from "../test-support/fake-service.js";
import { showTool } from "../test-support/inspector.js";
import { App } from "./App.js";

afterEach(() => {
  cleanup();
});

const S = 1_000_000;

/** A 5-minute vertical lecture with chapters at 0, 60 s and 80 s. */
function lecture(markers = true): ProjectSnapshotV1 {
  const builder = new ProjectBuilder("shorts").named("Fractions");
  builder.withAsset(MEDIA_FIXTURES.youtubeImage, {
    id: "rec",
    kind: "video",
    probe: { ...MEDIA_FIXTURES.youtubeImage.expectedProbe, durationUs: 300 * S },
  });
  builder.withTrack("video", { id: "v" });
  builder.withClip("v", "rec", {
    id: "lesson",
    timelineStartUs: 0,
    timelineDurationUs: 300 * S,
    sourceStartUs: 0,
    sourceDurationUs: 300 * S,
  });
  const snapshot = builder.build();
  const variant = snapshot.variants[snapshot.activeVariantId]!;
  return {
    ...snapshot,
    variants: {
      [variant.id]: {
        ...variant,
        aspectRatio: "9:16",
        ...(markers
          ? {
              markers: [
                { id: "a", atUs: 0, label: "Intro", color: "blue" as const },
                { id: "b", atUs: 60 * S, label: "Halves", color: "blue" as const },
                { id: "c", atUs: 80 * S, label: "Quarters", color: "blue" as const },
              ],
            }
          : {}),
      },
    },
  };
}

async function open(snapshot: ProjectSnapshotV1) {
  const client = new FakeServiceClient(snapshot);
  const store = createEditorStore({ client, createId: sequentialIds("s") });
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
  showTool("Export");
  return { client };
}

const card = () => screen.getByRole("region", { name: "Chapters as shorts" });

describe("chapters as shorts", () => {
  it("lists the chapters, warns about long ones, and exports the chosen ones as shorts", async () => {
    const { client } = await open(lecture());
    const list = await within(
      await screen.findByRole("region", { name: "Chapters as shorts" }),
    ).findByRole("list");
    expect(
      within(list)
        .getAllByRole("listitem")
        .map((item) => item.querySelector("span")?.textContent),
    ).toEqual([
      "Intro, 00:00.000 to 01:00.000 (01:00.000)",
      "Halves, 01:00.000 to 01:20.000 (00:20.000)",
      "Quarters, 01:20.000 to 05:00.000 (03:40.000)",
    ]);
    expect(within(card()).getByTestId("chapter-long-2")).toBeTruthy();
    expect(within(card()).queryByTestId("chapter-long-0")).toBeNull();

    fireEvent.click(within(within(list).getAllByRole("listitem")[2]!).getByRole("checkbox"));
    fireEvent.click(within(card()).getByRole("button", { name: "Export 2 shorts" }));
    await waitFor(() => expect(client.callsTo("createRender")).toHaveLength(2));
    expect(client.callsTo("createRender").map((call) => call.args[1])).toMatchObject([
      { preset: "tiktok", fileName: "Fractions - 01 Intro", range: { startUs: 0, endUs: 60 * S } },
      {
        preset: "tiktok",
        fileName: "Fractions - 02 Halves",
        range: { startUs: 60 * S, endUs: 80 * S },
      },
    ]);
    expect(within(card()).getByTestId("shorts-status").textContent).toMatch(/^Started 2 shorts\./);
    // They show in the list of exports with their part of the lecture.
    expect(screen.getByRole("list", { name: "Exports" }).textContent).toContain(
      "01:00.000 to 01:20.000",
    );
  });

  it("explains how to make chapters when there are none", async () => {
    await open(lecture(false));
    expect((await screen.findByRole("region", { name: "Chapters as shorts" })).textContent).toMatch(
      /Add a marker at the start of each chapter/,
    );
  });
});
