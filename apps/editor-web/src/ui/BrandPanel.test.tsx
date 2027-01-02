// @vitest-environment jsdom
import type { BrandKitV1, ProjectSnapshotV1, SourceAssetV1 } from "@opencut/contracts";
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
  const builder = new ProjectBuilder("brand-ui").named("Lesson");
  builder.withAsset(MEDIA_FIXTURES.youtubeImage, {
    id: "rec",
    kind: "video",
    probe: { ...MEDIA_FIXTURES.youtubeImage.expectedProbe, durationUs: 10 * S },
  });
  builder.withTrack("video", { id: "v" });
  builder.withClip("v", "rec", {
    id: "lesson",
    timelineStartUs: 0,
    timelineDurationUs: 10 * S,
    sourceStartUs: 0,
    sourceDurationUs: 10 * S,
  });
  return builder.build();
}

const LOGO: SourceAssetV1 = {
  id: "logo",
  kind: "image",
  sourceUri: "file:///brand/logo.png",
  fingerprint: "l".repeat(64),
  probe: MEDIA_FIXTURES.youtubeImage.expectedProbe,
  proxy: null,
  availability: "available",
};

async function open(brandKit: BrandKitV1 | null = null) {
  const snapshot = lesson();
  const client = new FakeServiceClient(snapshot);
  client.brandKit = brandKit;
  client.applyEdits = true;
  client.importResult = {
    revision: 1,
    accepted: [{ index: 0, displayName: "logo.png", status: "created", asset: LOGO }],
    rejected: [],
  };
  const store = createEditorStore({ client, createId: sequentialIds("b") });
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
  showTool("Brand");
  return { client, store };
}

const panel = () => screen.getByRole("region", { name: "Brand" });

describe("the brand kit", () => {
  it("makes, saves and applies a kit with a logo", async () => {
    const { client, store } = await open();
    fireEvent.click(await within(panel()).findByRole("button", { name: "Make a brand kit" }));
    fireEvent.change(within(panel()).getByLabelText("Name"), { target: { value: "Hill School" } });
    fireEvent.change(within(panel()).getByLabelText("Accent colour"), {
      target: { value: "#ffc83d" },
    });
    fireEvent.change(within(panel()).getByLabelText("Title font"), { target: { value: "lora" } });
    const logo = within(panel()).getByLabelText("Logo");
    fireEvent.change(logo, { target: { value: '"C:\\Brand\\logo.png"' } });
    fireEvent.blur(logo);
    expect(within(panel()).getByTestId("Logo-file").textContent).toBe("logo.png");
    fireEvent.change(within(panel()).getByLabelText("Logo corner"), {
      target: { value: "bottom_right" },
    });

    fireEvent.click(within(panel()).getByRole("button", { name: "Save brand kit" }));
    await waitFor(() =>
      expect(client.brandKit).toMatchObject({
        name: "Hill School",
        colors: { text: "#ffffff", accent: "#ffc83d" },
        headingFontId: "lora",
        logo: { sourceUri: "C:\\Brand\\logo.png", corner: "bottom_right", sizePercent: 12 },
        introUri: null,
      }),
    );
    // No intro or outro in the kit, so those parts cannot be chosen.
    expect(within(panel()).getByLabelText("Intro at the start")).toHaveProperty("disabled", true);

    fireEvent.click(within(panel()).getByRole("button", { name: "Apply brand kit" }));
    await waitFor(() =>
      expect(within(panel()).getByTestId("brand-status").textContent).toBe(
        "Added or changed: logo. Undo takes back each step.",
      ),
    );
    expect(client.callsTo("importAssets")[0]?.args[1]).toMatchObject({
      sourceUris: ["C:\\Brand\\logo.png"],
    });
    const top = activeVariant(store.getState().project.snapshot)!.tracks.reduce((a, b) =>
      b.order > a.order ? b : a,
    );
    expect(top.kind).toBe("graphic");
    expect(top.clips[0]).toMatchObject({
      assetId: "logo",
      timelineDurationUs: 10 * S,
      opacity: 0.9,
    });
  });

  it("loads the saved kit, and removes it", async () => {
    const { client } = await open({
      name: "Saved",
      colors: { text: "#000000", accent: "#ffffff" },
      headingFontId: "inter",
      bodyFontId: "inter",
      logo: null,
      introUri: "/brand/intro.mp4",
      outroUri: null,
    });
    expect(((await within(panel()).findByLabelText("Name")) as HTMLInputElement).value).toBe(
      "Saved",
    );
    expect(within(panel()).getByTestId("Intro-file").textContent).toBe("intro.mp4");
    fireEvent.click(within(panel()).getByRole("button", { name: "Remove brand kit" }));
    await waitFor(() => expect(client.callsTo("saveBrandKit").at(-1)?.args[0]).toBeNull());
    expect(await within(panel()).findByRole("button", { name: "Make a brand kit" })).toBeTruthy();
  });
});
