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

function lesson(): ProjectSnapshotV1 {
  const builder = new ProjectBuilder("blur-tab").named("Lesson");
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
  return builder.build();
}

async function open() {
  const snapshot = lesson();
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
  showTool("Blur");
  return { client, store };
}

const panel = () => screen.getByRole("region", { name: "Blur" });
const commands = (client: FakeServiceClient) =>
  client
    .callsTo("applyCommand")
    .map((call) => (call.args[1] as { command: EditCommandV1 }).command);

describe("Blur tab", () => {
  it("adds a blur at the playhead above the video, selects it, and outlines it on the Preview", async () => {
    const { client, store } = await open();
    act(() => store.setPlayhead(1_000_000));
    fireEvent.click(within(panel()).getByRole("button", { name: "Add blur at playhead" }));
    await waitFor(() => expect(commands(client)).toHaveLength(2));
    expect(commands(client)[0]).toMatchObject({ type: "add_track", track: { kind: "graphic" } });
    expect(commands(client)[1]).toMatchObject({
      type: "add_clip",
      clip: {
        timelineStartUs: 1_000_000,
        timelineDurationUs: 3_000_000,
        generatedContent: { type: "blur", shape: "rectangle", strengthPx: 24 },
      },
    });
    expect(await screen.findByRole("button", { name: /^Blur, graphic clip/ })).toBeTruthy();
    expect(screen.getByTestId("blur-outline").getAttribute("style")).toContain("left: 35%");
  });

  it("changes shape, strength, and area, each as one edit", async () => {
    const { client, store } = await open();
    fireEvent.click(within(panel()).getByRole("button", { name: "Add blur at playhead" }));
    await waitFor(() => expect(commands(client)).toHaveLength(2));
    await waitFor(() => expect(store.getState().selection.clips).toHaveLength(1));

    fireEvent.click(within(panel()).getByRole("button", { name: "Oval" }));
    await waitFor(() => expect(commands(client)).toHaveLength(3));
    expect(commands(client)[2]).toMatchObject({ type: "update_blur", shape: "ellipse" });

    const set = (label: string, value: string) => {
      const field = within(panel()).getByLabelText(label);
      fireEvent.change(field, { target: { value } });
      fireEvent.blur(field);
    };
    set("Strength (pixels)", "60");
    await waitFor(() => expect(commands(client)).toHaveLength(4));
    expect(commands(client)[3]).toMatchObject({ strengthPx: 60, shape: "ellipse" });
    set("Left (%)", "10");
    await waitFor(() => expect(commands(client)).toHaveLength(5));
    expect(commands(client)[4]).toMatchObject({
      region: { x: 0.1, y: 0.35, width: 0.3, height: 0.3 },
    });
    await waitFor(() =>
      expect(screen.getByTestId("blur-outline").getAttribute("data-shape")).toBe("ellipse"),
    );
  });
});
