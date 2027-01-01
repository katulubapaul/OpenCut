// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { join } from "node:path";

import type { ClipV1, ProjectSnapshotV1, RenderJobV1 } from "@opencut/contracts";
import { FONT_FILES_DIR } from "@opencut/fonts/node";
import { DEFAULT_TEXT_STYLE } from "@opencut/text-render";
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
import { renderStatusView } from "./operation-status.js";
import { showTool } from "../test-support/inspector.js";

afterEach(() => {
  cleanup();
});

function lesson(): ProjectSnapshotV1 {
  const builder = new ProjectBuilder("export-panel").named("Lesson One");
  builder.withAsset(MEDIA_FIXTURES.youtubeImage, { id: "slides" });
  builder.withTrack("video", { id: "v1" });
  builder.withClip("v1", "slides", { id: "clip" });
  return builder.build() as ProjectSnapshotV1;
}

async function open(snapshot = lesson(), setup: (client: FakeServiceClient) => void = () => {}) {
  const client = new FakeServiceClient(snapshot);
  setup(client);
  client.applyEdits = true;
  const recorder = createEventRecorder();
  const store = createEditorStore({
    client,
    connectEvents: recorder.connectEvents,
    createId: sequentialIds("x"),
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
  showTool("Export");
  return { client, store, recorder, snapshot };
}

const panel = () => screen.getByRole("region", { name: "Export" });

describe("ExportPanel glyph warnings", () => {
  /** The lesson with a Bebas Neue title that has Cyrillic and an arrow. */
  function titled(): ProjectSnapshotV1 {
    const snapshot = lesson();
    const variant = snapshot.variants[snapshot.activeVariantId]!;
    const title: ClipV1 = {
      id: "title",
      assetId: null,
      timelineStartUs: 1_500_000,
      timelineDurationUs: 1_000_000,
      sourceStartUs: 0,
      sourceDurationUs: 1_000_000,
      transform: null,
      gain: null,
      generatedContent: {
        type: "text",
        text: "Урок → one",
        style: {
          fontFamily: "sans-serif",
          fontSizePx: 40,
          color: "#fff",
          backgroundColor: null,
          align: "center",
        },
        textStyle: { ...DEFAULT_TEXT_STYLE, fontId: "bebas_neue" },
      },
    };
    snapshot.variants[snapshot.activeVariantId] = {
      ...variant,
      tracks: [...variant.tracks, { id: "g", kind: "graphic", order: 5, clips: [title] } as never],
    };
    return snapshot;
  }

  it("names the characters a font cannot draw, and still allows the export", async () => {
    const bytes = readFileSync(join(FONT_FILES_DIR, "BebasNeue.ttf"));
    await open(titled(), (client) => {
      client.fontFiles.set(
        "BebasNeue.ttf",
        bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
      );
    });
    const warning = await within(panel()).findByTestId("glyph-warnings");
    expect(warning.textContent).toBe(
      "Some text uses characters its font cannot draw. They will show in a different font. Change the font or the text, or export anyway.“Урок → one” at 00:01.500: Bebas Neue has no “У” (U+0423), “р” (U+0440), “о” (U+043E), “к” (U+043A) and “→” (U+2192).",
    );
    expect(
      (within(panel()).getByRole("button", { name: /^Export / }) as HTMLButtonElement).disabled,
    ).toBe(false);
  });

  it("shows nothing when the font cannot be loaded", async () => {
    const { client } = await open(titled());
    await waitFor(() =>
      expect(client.calls.some((call) => call.method === "getFontFile")).toBe(true),
    );
    expect(within(panel()).queryByTestId("glyph-warnings")).toBeNull();
  });
});

function event(snapshot: ProjectSnapshotV1, job: RenderJobV1) {
  return {
    schemaVersion: 1 as const,
    eventId: `e-${job.status}-${job.updatedAt}`,
    projectId: snapshot.projectId,
    occurredAt: job.updatedAt,
    type: "job.changed" as const,
    payload: job,
  };
}

describe("export panel", () => {
  it("shows what the preset makes and where it goes before exporting", async () => {
    const { client, snapshot } = await open();
    const form = await within(panel()).findByRole("form", { name: "Export a video" });
    const details = within(form).getByTestId("export-details");
    expect(details.textContent).toBe(
      "Aspect ratio16:9 horizontalResolution1920 x 1080Frame rate30 fpsFormatMP4 (H.264 video, AAC audio)Length00:05.000Destination/Users/me/.opencut/projects/p/renders/lesson-one-youtube-r0.mp4",
    );
    fireEvent.change(within(form).getByLabelText("File name"), { target: { value: "Final cut" } });
    expect(within(form).getByTestId("export-destination").textContent).toBe(
      "/Users/me/.opencut/projects/p/renders/Final cut.mp4",
    );

    // The TikTok preset does not fit a 16:9 version.
    fireEvent.change(within(form).getByLabelText("Preset"), { target: { value: "tiktok" } });
    expect(within(form).getByRole("alert").textContent).toMatch(
      /^The TikTok preset makes 9:16 videos, but Main is 16:9/,
    );
    expect(
      (within(form).getByRole("button", { name: "Export TikTok video" }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
    fireEvent.change(within(form).getByLabelText("Preset"), { target: { value: "youtube" } });
    fireEvent.click(within(form).getByRole("button", { name: "Export YouTube video" }));
    await waitFor(() => expect(client.callsTo("createRender")).toHaveLength(1));
    expect(client.callsTo("createRender")[0]?.args[1]).toMatchObject({
      projectRevision: snapshot.revision,
      variantId: snapshot.activeVariantId,
      preset: "youtube",
      fileName: "Final cut",
    });
    expect(screen.getByTestId("edit-announcement").textContent).toMatch(
      /^Export of Final cut.mp4 started. You can keep editing/,
    );
  });

  it("follows progress, completion, failure, and cancellation", async () => {
    const { client, store, recorder, snapshot } = await open();
    const form = await within(panel()).findByRole("form", { name: "Export a video" });
    fireEvent.click(within(form).getByRole("button", { name: "Export YouTube video" }));
    await waitFor(() => expect(client.renders).toHaveLength(1));
    const job = client.renders[0]!;
    const item = await within(panel()).findByTestId(`render-${job.id}`);
    expect(within(item).getByTestId("render-status").textContent).toMatch(/^Waiting\./);
    const handlers = recorder.connections[0]!.handlers;

    const eta = new Date(Date.now() + 90_000).toISOString();
    act(() => {
      handlers.onEvent(
        event(snapshot, {
          ...job,
          status: "rendering",
          progress: {
            percent: 42.5,
            phase: "rendering",
            processedDurationUs: 2_000_000,
            estimatedCompletionAt: eta,
          },
          updatedAt: "2025-01-01T00:00:01.000Z",
        }),
      );
    });
    expect(within(item).getByTestId("render-status").textContent).toMatch(
      /^Rendering\. Encoding the video\. You can keep editing\. 42%\. 00:02\.000 of 00:05\.000 rendered\. About (1|2) min left\.$/,
    );
    expect((within(item).getByRole("progressbar") as HTMLProgressElement).value).toBe(42.5);

    act(() => {
      handlers.onEvent(
        event(snapshot, {
          ...job,
          status: "completed",
          progress: {
            percent: 100,
            phase: "completed",
            processedDurationUs: 5_000_000,
            estimatedCompletionAt: null,
          },
          outputUri: "file:///Users/me/.opencut/projects/p/renders/lesson-youtube.mp4",
          outputSizeBytes: 2_500_000,
          updatedAt: "2025-01-01T00:00:02.000Z",
        }),
      );
    });
    expect(within(item).getByTestId("render-saved").textContent).toBe(
      `Saved to /Users/me/.opencut/projects/p/renders/${job.fileName} (2.5 MB).`,
    );
    const link = await within(item).findByRole("link", { name: `Download ${job.fileName}` });
    expect(link.getAttribute("href")).toBe(`/api/media/${job.id}-download`);
    fireEvent.click(within(item).getByRole("button", { name: "Play here" }));
    expect(
      (await within(item).findByLabelText(`Exported video ${job.fileName}`)).getAttribute("src"),
    ).toBe(`/api/media/${job.id}`);
    // A late progress event does not undo the completion.
    act(() => {
      handlers.onEvent(
        event(snapshot, { ...job, status: "rendering", updatedAt: "2025-01-01T00:00:01.500Z" }),
      );
    });
    expect(within(item).getByTestId("render-status").textContent).toMatch(/^Finished\./);

    // A failure is explained and can be retried.
    const second = (await store.startRender({
      variantId: snapshot.activeVariantId,
      preset: "youtube",
      fileName: "b",
    }))!;
    act(() => {
      handlers.onEvent(
        event(snapshot, {
          ...second,
          status: "failed",
          errorCode: "RENDER_DISK_FULL",
          errorMessage:
            "There is not enough disk space to write the video. Free some space, then export again.",
          updatedAt: "2025-01-01T00:00:03.000Z",
        }),
      );
    });
    const failed = within(panel()).getByTestId(`render-${second.id}`);
    expect(within(failed).getByRole("alert").textContent).toBe(
      "There is not enough disk space to write the video. Free some space, then export again.",
    );
    fireEvent.click(within(failed).getByRole("button", { name: "Export again" }));
    await waitFor(() => expect(client.callsTo("createRender")).toHaveLength(3));

    const third = client.renders[2]!;
    const queued = await within(panel()).findByTestId(`render-${third.id}`);
    fireEvent.click(
      within(queued).getByRole("button", { name: `Cancel export of ${third.fileName}` }),
    );
    await waitFor(() =>
      expect(within(queued).getByTestId("render-status").textContent).toMatch(/^Cancelled\./),
    );
  });

  it("saves the frame at the playhead as a PNG and shows it when finished", async () => {
    const { client, store, recorder, snapshot } = await open();
    await within(panel()).findByRole("form", { name: "Export a video" });
    act(() => store.setPlayhead(2_500_000));
    const card = within(panel()).getByRole("region", { name: "Save this frame" });
    expect(within(card).getByText(/^Saves the frame/).textContent).toBe(
      "Saves the frame at the playhead, 00:02.500, of Main as a 1920 x 1080 PNG picture, exactly as it looks in the YouTube export. Use it for a thumbnail or a slide.",
    );
    fireEvent.click(within(card).getByRole("button", { name: "Save frame as PNG" }));
    await waitFor(() => expect(client.callsTo("createRender")).toHaveLength(1));
    expect(client.callsTo("createRender")[0]?.args[1]).toMatchObject({
      variantId: snapshot.activeVariantId,
      preset: "youtube",
      fileName: null,
      stillAtUs: 2_500_000,
    });
    expect(screen.getByTestId("edit-announcement").textContent).toBe(
      "Saving the frame as the picture lesson-youtube-frame.png. You can keep editing.",
    );
    const job = client.renders[0]!;
    const item = await within(panel()).findByTestId(`render-${job.id}`);
    expect(item.textContent).toMatch(
      /^lesson-youtube-frame\.png \(frame at 00:02\.500, YouTube, Main, revision 0\)/,
    );

    const handlers = recorder.connections[0]!.handlers;
    act(() => {
      handlers.onEvent(
        event(snapshot, {
          ...job,
          status: "rendering",
          progress: {
            percent: 50,
            phase: "rendering",
            processedDurationUs: 500_000,
            estimatedCompletionAt: null,
          },
          updatedAt: "2025-01-01T00:00:01.000Z",
        }),
      );
    });
    // No video timings for a picture.
    expect(within(item).getByTestId("render-status").textContent).toBe(
      "Rendering. Drawing the frame. You can keep editing. 50%.",
    );
    act(() => {
      handlers.onEvent(
        event(snapshot, {
          ...job,
          status: "completed",
          progress: {
            percent: 100,
            phase: "completed",
            processedDurationUs: 1_000_000,
            estimatedCompletionAt: null,
          },
          outputUri: "file:///Users/me/.opencut/projects/p/renders/lesson-youtube-frame.png",
          outputSizeBytes: 812_000,
          updatedAt: "2025-01-01T00:00:02.000Z",
        }),
      );
    });
    expect(within(item).getByTestId("render-status").textContent).toBe(
      "Finished. The picture is ready.",
    );
    await within(item).findByRole("link", { name: `Download ${job.fileName}` });
    fireEvent.click(within(item).getByRole("button", { name: "Show here" }));
    expect(
      (await within(item).findByRole("img", { name: `Saved frame ${job.fileName}` })).getAttribute(
        "src",
      ),
    ).toBe(`/api/media/${job.id}`);

    // A failed picture is saved again at the same time.
    act(() => {
      handlers.onEvent(
        event(snapshot, {
          ...job,
          status: "failed",
          errorCode: "RENDER_ENCODE_FAILED",
          errorMessage: "FFmpeg could not encode the video.",
          updatedAt: "2025-01-01T00:00:03.000Z",
        }),
      );
    });
    fireEvent.click(within(item).getByRole("button", { name: "Save the frame again" }));
    await waitFor(() => expect(client.callsTo("createRender")).toHaveLength(2));
    expect(client.callsTo("createRender")[1]?.args[1]).toMatchObject({ stillAtUs: 2_500_000 });
  });

  it("does not offer a frame of an empty timeline", async () => {
    const empty = new ProjectBuilder("empty").named("Empty").build() as ProjectSnapshotV1;
    await open(empty);
    const card = await within(panel()).findByRole("region", { name: "Save this frame" });
    expect(
      (within(card).getByRole("button", { name: "Save frame as PNG" }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
  });

  it("can leave captions out of the picture, and offers it only when there are captions", async () => {
    const { client } = await open();
    const form = await within(panel()).findByRole("form", { name: "Export a video" });
    expect(within(form).queryByLabelText("Burn captions into the video")).toBeNull();
    cleanup();

    const snapshot = lesson();
    const variant = snapshot.variants[snapshot.activeVariantId]!;
    snapshot.variants[variant.id] = {
      ...variant,
      tracks: [
        ...variant.tracks,
        {
          id: "c1",
          kind: "caption",
          order: 9,
          rippleEnabled: true,
          clips: [
            {
              id: "cap",
              assetId: null,
              timelineStartUs: 0,
              timelineDurationUs: 1_000_000,
              sourceStartUs: 0,
              sourceDurationUs: 1_000_000,
              transform: null,
              gain: null,
              generatedContent: {
                type: "caption",
                text: "Halves",
                style: {
                  fontFamily: "sans-serif",
                  fontSizePx: 40,
                  color: "#fff",
                  backgroundColor: null,
                  align: "center",
                },
              },
            },
          ],
        } as never,
      ],
    };
    const opened = await open(snapshot);
    const withCaptions = await within(panel()).findByRole("form", { name: "Export a video" });
    const burn = within(withCaptions).getByLabelText("Burn captions into the video");
    expect((burn as HTMLInputElement).checked).toBe(true);
    fireEvent.click(within(withCaptions).getByRole("button", { name: "Export YouTube video" }));
    await waitFor(() => expect(opened.client.callsTo("createRender")).toHaveLength(1));
    expect(opened.client.callsTo("createRender")[0]?.args[1]).not.toHaveProperty("burnCaptions");
    fireEvent.click(burn);
    expect(within(withCaptions).getByText(/Upload them separately/)).toBeTruthy();
    fireEvent.change(within(withCaptions).getByLabelText("File name"), {
      target: { value: "no-captions" },
    });
    fireEvent.click(within(withCaptions).getByRole("button", { name: "Export YouTube video" }));
    await waitFor(() => expect(opened.client.callsTo("createRender")).toHaveLength(2));
    expect(opened.client.callsTo("createRender")[1]?.args[1]).toMatchObject({
      burnCaptions: false,
    });
    expect(
      (await within(panel()).findByTestId(`render-${opened.client.renders[1]!.id}`)).textContent,
    ).toContain("(no captions, YouTube");
    expect(client.callsTo("createRender")).toHaveLength(0);
  });

  it("maps every render state to a label and a description", () => {
    for (const status of [
      "queued",
      "preparing",
      "rendering",
      "verifying",
      "completed",
      "failed",
      "cancelled",
    ] as const) {
      const view = renderStatusView(status);
      expect(view.label.length).toBeGreaterThan(0);
      expect(view.description.length).toBeGreaterThan(0);
    }
  });
});
