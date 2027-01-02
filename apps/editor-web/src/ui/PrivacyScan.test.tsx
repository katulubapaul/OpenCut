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
import { showTool } from "../test-support/inspector.js";
import { App } from "./App.js";

afterEach(() => {
  cleanup();
});

const S = 1_000_000;

function lesson(): ProjectSnapshotV1 {
  const builder = new ProjectBuilder("privacy-ui").named("Coding");
  const probe = MEDIA_FIXTURES.youtubeImage.expectedProbe;
  builder.withAsset(MEDIA_FIXTURES.youtubeImage, {
    id: "rec",
    kind: "video",
    probe: {
      ...probe,
      durationUs: 30 * S,
      streams: [{ ...probe.streams[0]!, kind: "video", width: 1920, height: 1080 }],
    },
  });
  builder.withTrack("video", { id: "v" });
  builder.withClip("v", "rec", {
    id: "screen",
    timelineStartUs: 0,
    timelineDurationUs: 30 * S,
    sourceStartUs: 0,
    sourceDurationUs: 30 * S,
  });
  return builder.build();
}

async function open() {
  const snapshot = lesson();
  const client = new FakeServiceClient(snapshot);
  client.applyEdits = true;
  client.privacyScan = {
    framesRead: 12,
    findings: [
      {
        kind: "api_key",
        preview: "sk-p…Stuv",
        startUs: 4 * S,
        endUs: 9 * S,
        region: { x: 0.2, y: 0.4, width: 0.3, height: 0.05 },
      },
      {
        kind: "email",
        preview: "ma…@hillschool.org",
        startUs: 12 * S,
        endUs: 20 * S,
        region: { x: 0.05, y: 0.02, width: 0.2, height: 0.04 },
      },
    ],
  };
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
  showTool("Blur");
  act(() => store.setSelection([{ trackId: "v", clipId: "screen" }]));
  return { client, store };
}

const group = () => screen.getByRole("group", { name: "Find private information" });

describe("finding private information", () => {
  it("scans the clip, lists what it found, and blurs the chosen ones", async () => {
    const { client, store } = await open();
    fireEvent.click(within(group()).getByRole("button", { name: "Scan this clip" }));
    expect(await within(group()).findByTestId("privacy-summary")).toHaveProperty(
      "textContent",
      "Found 2 things to hide.",
    );
    expect(client.callsTo("scanPrivacy")[0]?.args[1]).toEqual({
      assetId: "rec",
      sourceStartUs: 0,
      sourceDurationUs: 30 * S,
    });
    const items = within(within(group()).getByRole("list")).getAllByRole("listitem");
    expect(items.map((item) => item.querySelector("span")?.textContent)).toEqual([
      "Key or token sk-p…Stuv, 00:04.000 to 00:09.000",
      "Email address ma…@hillschool.org, 00:12.000 to 00:20.000",
    ]);
    fireEvent.click(within(items[1]!).getByRole("button", { name: /^Show/ }));
    expect(store.getState().playheadUs).toBe(12 * S);

    // Only the key.
    fireEvent.click(within(items[1]!).getByRole("checkbox"));
    fireEvent.click(within(group()).getByRole("button", { name: "Blur 1 selected" }));
    await waitFor(() =>
      expect(within(group()).getByTestId("privacy-announcement").textContent).toMatch(
        /^Added 1 blur on the graphics tracks\./,
      ),
    );
    const blurs = activeVariant(store.getState().project.snapshot)!
      .tracks.flatMap((track) => track.clips)
      .filter((clip) => clip.generatedContent?.type === "blur");
    expect(blurs).toHaveLength(1);
    expect(blurs[0]).toMatchObject({
      timelineStartUs: 4 * S,
      timelineDurationUs: 5 * S,
      generatedContent: { region: { x: 0.2, y: 0.4, width: 0.3, height: 0.05 } },
    });
    // The video stays selected, so the message stays in view.
    expect(store.getState().selection.clips).toEqual([{ trackId: "v", clipId: "screen" }]);
  });

  it("says when nothing was found, and when the scan failed", async () => {
    const { client } = await open();
    client.privacyScan = { framesRead: 3, findings: [] };
    fireEvent.click(within(group()).getByRole("button", { name: "Scan this clip" }));
    expect((await within(group()).findByTestId("privacy-summary")).textContent).toMatch(
      /^Nothing private found in 3 frames\./,
    );
    client.privacyScan = null;
    fireEvent.click(within(group()).getByRole("button", { name: "Scan this clip" }));
    expect((await within(group()).findByRole("alert")).textContent).toMatch(
      /^The clip was not scanned\./,
    );
  });
});
