import { DEFAULT_DEAD_TIME_OPTIONS, findDeadTime, type DeadTimeSkip } from "@opencut/timeline-core";
import { useId, useMemo, useState } from "react";

import { useEditor, useEditorState } from "./editor-context.js";
import { formatTimecode } from "./timecode.js";

/*
 * "Speed up pauses", in the Transcript tab: the pauses where nobody speaks (typing,
 * waiting for a program, thinking) play faster instead of being cut, so viewers still
 * see what happens on screen. The pauses come from the Transcripts, so the lesson must
 * be transcribed first. The list shows each pause before anything changes; applying is
 * one edit, which Undo takes back.
 */

const SPEEDS = [2, 3, 4] as const;
const MIN_PAUSES_S = [1, 1.5, 2, 3, 5, 10] as const;

const SKIP_TEXT: Readonly<Record<DeadTimeSkip, string>> = {
  other_sound: "music or another untranscribed sound plays there",
  transition: "a transition runs there",
  too_fast: "the clip already plays too fast",
};

const seconds = (us: number) => `${(us / 1_000_000).toFixed(1)} s`;

export function SpeedUpPauses() {
  const { store } = useEditor();
  const snapshot = useEditorState((state) => state.project.snapshot);
  const [speed, setSpeed] = useState<number>(DEFAULT_DEAD_TIME_OPTIONS.speed);
  const [minPauseS, setMinPauseS] = useState(DEFAULT_DEAD_TIME_OPTIONS.minPauseUs / 1_000_000);
  const [announcement, setAnnouncement] = useState("");
  const [busy, setBusy] = useState(false);
  const speedId = useId();
  const pauseId = useId();
  const plan = useMemo(
    () =>
      snapshot === null
        ? null
        : findDeadTime(snapshot, {
            ...DEFAULT_DEAD_TIME_OPTIONS,
            speed,
            minPauseUs: Math.round(minPauseS * 1_000_000),
          }),
    [snapshot, speed, minPauseS],
  );
  if (snapshot === null || plan === null) return null;
  const hasTranscripts = Object.values(snapshot.transcripts).some(
    (transcript) => transcript.status === "completed" || transcript.status === "partial",
  );

  async function apply(): Promise<void> {
    if (plan === null || plan.ranges.length === 0 || snapshot === null) return;
    setBusy(true);
    const count = plan.ranges.length;
    const saved = plan.savedUs;
    const done = await store.dispatchCommand({
      type: "speed_up_timeline_ranges",
      variantId: snapshot.activeVariantId,
      ranges: plan.ranges,
      speed,
    });
    setBusy(false);
    setAnnouncement(
      done
        ? `Sped up ${String(count)} pause${count === 1 ? "" : "s"} ${String(speed)} times. The lesson is ${seconds(saved)} shorter. Undo brings them back.`
        : "The pauses were not sped up. Try again.",
    );
  }

  return (
    <section aria-labelledby={`${speedId}-heading`} className="panel-card speed-up-pauses">
      <h4 id={`${speedId}-heading`}>Speed up pauses</h4>
      <p className="hint">
        Plays the parts where nobody speaks faster, so viewers still see what you do on screen. A
        short pause is kept next to every word.
      </p>
      <div className="field-row">
        <div className="field">
          <label htmlFor={speedId}>Speed</label>
          <select
            id={speedId}
            value={speed}
            onChange={(event) => setSpeed(Number(event.target.value))}
          >
            {SPEEDS.map((value) => (
              <option key={value} value={value}>
                {value}× faster
              </option>
            ))}
          </select>
        </div>
        <div className="field">
          <label htmlFor={pauseId}>Pauses longer than</label>
          <select
            id={pauseId}
            value={minPauseS}
            onChange={(event) => setMinPauseS(Number(event.target.value))}
          >
            {MIN_PAUSES_S.map((value) => (
              <option key={value} value={value}>
                {value} s
              </option>
            ))}
          </select>
        </div>
      </div>
      {!hasTranscripts ? (
        <p className="hint" data-testid="speed-up-summary">
          Transcribe the lesson first (above): the pauses are found from its words.
        </p>
      ) : plan.ranges.length === 0 ? (
        <p className="hint" data-testid="speed-up-summary">
          No pauses of {minPauseS} s or more to speed up.
        </p>
      ) : (
        <>
          <p data-testid="speed-up-summary">
            {plan.ranges.length} pause{plan.ranges.length === 1 ? "" : "s"}, {seconds(plan.savedUs)}{" "}
            shorter.
          </p>
          <ul aria-label="Pauses to speed up" className="speed-up-list">
            {plan.ranges.map((range) => (
              <li key={range.startUs}>
                <button
                  type="button"
                  className="link-button"
                  title="Move the playhead here"
                  onClick={() => store.setPlayhead(range.startUs)}
                >
                  {formatTimecode(range.startUs)}
                </button>{" "}
                to {formatTimecode(range.endUs)} ({seconds(range.endUs - range.startUs)})
              </li>
            ))}
          </ul>
        </>
      )}
      {plan.skipped.length > 0 ? (
        <p className="hint" data-testid="speed-up-skipped">
          Left at normal speed:{" "}
          {plan.skipped
            .map((item) => `${formatTimecode(item.range.startUs)} (${SKIP_TEXT[item.reason]})`)
            .join("; ")}
          .
        </p>
      ) : null}
      {hasTranscripts && plan.untranscribedClips > 0 ? (
        <p className="hint">
          {plan.untranscribedClips} clip{plan.untranscribedClips === 1 ? " has" : "s have"} sound
          without a transcript, so {plan.untranscribedClips === 1 ? "its" : "their"} pauses are not
          found and the time under {plan.untranscribedClips === 1 ? "it" : "them"} is left alone.
        </p>
      ) : null}
      <button
        type="button"
        className="button-primary"
        disabled={busy || plan.ranges.length === 0}
        onClick={() => void apply()}
      >
        Speed up{" "}
        {plan.ranges.length === 0
          ? "pauses"
          : `${String(plan.ranges.length)} pause${plan.ranges.length === 1 ? "" : "s"}`}
      </button>
      <p role="status" aria-live="polite" data-testid="speed-up-announcement">
        {announcement}
      </p>
    </section>
  );
}
