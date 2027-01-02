import type { ExportPresetInfoV1, TimelineVariantV1 } from "@opencut/contracts";
import { markersOf } from "@opencut/timeline-core";
import { useId, useState } from "react";

import { chaptersOf, MAX_SHORT_US, shortFileName } from "../timeline/chapters.js";
import { useEditor, useEditorState } from "./editor-context.js";
import { variantLabel } from "./LayoutPanel.js";
import { formatTimecode } from "./timecode.js";

/*
 * "Chapters as shorts", in the Export tab: each chapter of a long lecture (from its
 * Markers) exported as a video of its own, with the chosen version and preset. A vertical
 * version with the TikTok preset makes shorts for TikTok, Reels and YouTube Shorts. The
 * project is not changed: each export is the version cut to the chapter.
 */

export function ChapterShorts({
  variant,
  preset,
  disabled,
  burnCaptions,
}: {
  variant: TimelineVariantV1;
  preset: ExportPresetInfoV1;
  disabled: boolean;
  burnCaptions: boolean;
}) {
  const { store } = useEditor();
  const projectName = useEditorState((state) => state.project.snapshot?.name ?? "Lesson");
  const chapters = chaptersOf(markersOf(variant), variant.durationUs);
  const [chosen, setChosen] = useState<ReadonlySet<number> | null>(null);
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const headingId = useId();
  const picked = chosen ?? new Set(chapters.map((chapter) => chapter.index));
  const vertical = variant.aspectRatio === "9:16";

  async function start(): Promise<void> {
    setBusy(true);
    let started = 0;
    let failed = 0;
    for (const chapter of chapters) {
      if (!picked.has(chapter.index)) continue;
      const job = await store.startRender({
        variantId: variant.id,
        preset: preset.id,
        fileName: shortFileName(projectName, chapter),
        range: { startUs: chapter.startUs, endUs: chapter.endUs },
        ...(burnCaptions ? {} : { burnCaptions: false }),
        quiet: true,
      });
      // One that cannot start (a name already taken) does not stop the others.
      if (job === null) failed += 1;
      else started += 1;
    }
    setBusy(false);
    const notStarted =
      failed === 0 ? "" : ` ${String(failed)} could not start; the message above says why.`;
    setMessage(
      started === 0
        ? `No short was started.${notStarted}`
        : `Started ${String(started)} short${started === 1 ? "" : "s"}. They render one after another below; you can keep editing.${notStarted}`,
    );
  }

  return (
    <section className="panel-card chapter-shorts" aria-labelledby={headingId}>
      <h4 id={headingId}>Chapters as shorts</h4>
      {chapters.length === 0 ? (
        <p className="hint">
          Add a marker at the start of each chapter (Markers tab), then export each chapter as a
          short video of its own.
        </p>
      ) : (
        <>
          <p className="hint">
            Each chapter becomes a {preset.name} video of its own, from {variantLabel(variant)}.
            {vertical
              ? ""
              : " For TikTok, Reels and YouTube Shorts, make a vertical version in Versions and layout and choose it above."}
          </p>
          <ul aria-label="Chapters" className="chapter-list">
            {chapters.map((chapter) => {
              const long = chapter.endUs - chapter.startUs > MAX_SHORT_US;
              return (
                <li key={chapter.index}>
                  <label className="field-inline">
                    <input
                      type="checkbox"
                      checked={picked.has(chapter.index)}
                      onChange={() => {
                        const next = new Set(picked);
                        if (next.has(chapter.index)) next.delete(chapter.index);
                        else next.add(chapter.index);
                        setChosen(next);
                      }}
                    />
                    <span>
                      {chapter.title}, {formatTimecode(chapter.startUs)} to{" "}
                      {formatTimecode(chapter.endUs)} (
                      {formatTimecode(chapter.endUs - chapter.startUs)})
                    </span>
                  </label>
                  {long ? (
                    <p className="hint" data-testid={`chapter-long-${String(chapter.index)}`}>
                      Longer than 3 minutes: YouTube Shorts and Instagram Reels take up to 3
                      minutes.
                    </p>
                  ) : null}
                </li>
              );
            })}
          </ul>
          <button
            type="button"
            disabled={disabled || busy || picked.size === 0}
            onClick={() => void start()}
          >
            Export {picked.size} short{picked.size === 1 ? "" : "s"}
          </button>
        </>
      )}
      <p role="status" aria-live="polite" data-testid="shorts-status">
        {message}
      </p>
    </section>
  );
}
