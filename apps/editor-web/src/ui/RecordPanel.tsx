import { buildLayoutCommand } from "@opencut/timeline-core";
import type { EditCommandV1 } from "@opencut/contracts";
import { useEffect, useId, useRef, useState } from "react";

import {
  browserScreenRecorder,
  ScreenRecordingError,
  type ScreenRecorderAccess,
  type ScreenRecordingOptions,
  type ScreenRecordingSession,
} from "../recording/screen-recorder.js";
import { activeVariant } from "../store/editor-store.js";
import { buildAddAssetCommands } from "../timeline/timeline-edits.js";
import { useEditor, useEditorState } from "./editor-context.js";
import { formatTimecode } from "./timecode.js";

/*
 * The Record tab: records the screen for a tutorial, with the microphone, the computer's
 * sound and the webcam. After a short countdown, recording runs until the person clicks
 * Stop (or stops sharing in the browser). Then both files are saved in the Project and
 * placed at the playhead where recording started: the screen on a video track, the
 * webcam on a new track above it, in the corner of a 16:9 version (Slides with presenter)
 * or the bottom half of a 9:16 one (Vertical split). Each placement is an undoable edit.
 */

export const COUNTDOWN_SECONDS = 3;

type RecordState =
  | { readonly kind: "idle" }
  | { readonly kind: "preparing" }
  | {
      readonly kind: "countdown";
      readonly session: ScreenRecordingSession;
      readonly remaining: number;
    }
  | {
      readonly kind: "recording";
      readonly session: ScreenRecordingSession;
      readonly startUs: number;
      readonly startedAt: number;
    }
  | { readonly kind: "saving" };

const OPTIONS_KEY = "opencut.screenRecording.options";
const DEFAULT_OPTIONS: ScreenRecordingOptions = {
  camera: true,
  microphone: true,
  computerSound: false,
};

function readOptions(): ScreenRecordingOptions {
  try {
    const saved = JSON.parse(localStorage.getItem(OPTIONS_KEY) ?? "{}") as Record<string, unknown>;
    return {
      camera: typeof saved["camera"] === "boolean" ? saved["camera"] : DEFAULT_OPTIONS.camera,
      microphone:
        typeof saved["microphone"] === "boolean" ? saved["microphone"] : DEFAULT_OPTIONS.microphone,
      computerSound:
        typeof saved["computerSound"] === "boolean"
          ? saved["computerSound"]
          : DEFAULT_OPTIONS.computerSound,
    };
  } catch {
    return DEFAULT_OPTIONS;
  }
}

function Elapsed({ startedAt }: { startedAt: number }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 250);
    return () => clearInterval(timer);
  }, []);
  const seconds = Math.max(0, Math.floor((now - startedAt) / 1000));
  return (
    <span data-testid="recording-elapsed">
      {Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, "0")}
    </span>
  );
}

function LevelMeter({ session }: { session: ScreenRecordingSession }) {
  const bar = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    let frame = 0;
    const draw = () => {
      if (bar.current !== null)
        bar.current.style.width = `${String(Math.round(session.level() * 100))}%`;
      frame = requestAnimationFrame(draw);
    };
    frame = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(frame);
  }, [session]);
  return (
    <span className="voice-over-meter" aria-hidden="true">
      <span ref={bar} className="voice-over-meter-level" />
    </span>
  );
}

function CameraPreview({ stream }: { stream: MediaStream }) {
  const video = useRef<HTMLVideoElement>(null);
  useEffect(() => {
    if (video.current !== null) video.current.srcObject = stream;
  }, [stream]);
  return (
    <video
      ref={video}
      className="record-camera-preview"
      autoPlay
      muted
      playsInline
      aria-label="Camera preview"
    />
  );
}

export function RecordPanel({ recorder }: { recorder?: ScreenRecorderAccess | undefined }) {
  const { store } = useEditor();
  const playheadUs = useEditorState((state) => state.playheadUs);
  const access = useRef<ScreenRecorderAccess>(recorder ?? browserScreenRecorder()).current;
  const [state, setState] = useState<RecordState>({ kind: "idle" });
  const [options, setOptions] = useState(readOptions);
  const [error, setError] = useState<string | null>(null);
  const [announcement, setAnnouncement] = useState("");
  const startRef = useRef<HTMLButtonElement>(null);
  const stopRef = useRef<HTMLButtonElement>(null);
  const hintId = useId();
  const current = useRef(state);
  current.current = state;

  // Leaving the Project while recording throws the recording away.
  useEffect(
    () => () => {
      const latest = current.current;
      if (latest.kind === "recording" || latest.kind === "countdown") latest.session.cancel();
    },
    [],
  );

  // The countdown, then recording.
  useEffect(() => {
    if (state.kind !== "countdown") return;
    const timer = setTimeout(() => {
      if (state.remaining > 1) {
        setState({ ...state, remaining: state.remaining - 1 });
        return;
      }
      const startUs = store.getState().playheadUs;
      state.session.begin();
      setState({ kind: "recording", session: state.session, startUs, startedAt: Date.now() });
      setAnnouncement(`Recording the screen from ${formatTimecode(startUs)}.`);
    }, 1_000);
    return () => clearTimeout(timer);
  }, [state, store]);

  useEffect(() => {
    if (state.kind === "recording" || state.kind === "countdown") stopRef.current?.focus();
  }, [state.kind]);

  function choose(name: keyof ScreenRecordingOptions, value: boolean): void {
    const next = { ...options, [name]: value };
    setOptions(next);
    try {
      localStorage.setItem(OPTIONS_KEY, JSON.stringify(next));
    } catch {
      // The choice is not kept; recording still works.
    }
  }

  async function prepare(): Promise<void> {
    setError(null);
    setAnnouncement("");
    setState({ kind: "preparing" });
    let session: ScreenRecordingSession;
    try {
      session = await access.prepare(options);
    } catch (failure) {
      setState({ kind: "idle" });
      if (failure instanceof ScreenRecordingError && failure.cancelled) {
        setAnnouncement(failure.message);
      } else {
        setError(
          failure instanceof ScreenRecordingError
            ? failure.message
            : "Screen recording could not start. Try again.",
        );
      }
      queueMicrotask(() => startRef.current?.focus());
      return;
    }
    session.onEnded(() => {
      const latest = current.current;
      if (latest.kind === "recording" && latest.session === session) void stop();
      else if (latest.kind === "countdown" && latest.session === session) discard();
    });
    if (options.computerSound && !session.sources.computerSound) {
      setAnnouncement(
        "The computer's sound is not recorded: this browser or the chosen window does not share it.",
      );
    }
    setState({ kind: "countdown", session, remaining: COUNTDOWN_SECONDS });
  }

  function discard(): void {
    const latest = current.current;
    if (latest.kind !== "recording" && latest.kind !== "countdown") return;
    latest.session.cancel();
    if (latest.kind === "recording") store.setPlayhead(latest.startUs);
    setState({ kind: "idle" });
    setAnnouncement("The screen recording was discarded.");
    queueMicrotask(() => startRef.current?.focus());
  }

  async function stop(): Promise<void> {
    const latest = current.current;
    if (latest.kind !== "recording") return;
    const { session, startUs } = latest;
    setState({ kind: "saving" });
    setAnnouncement("Saving the screen recording…");
    const files = await session.stop();
    const fail = (message: string) => {
      setState({ kind: "idle" });
      setAnnouncement("");
      setError(message);
      queueMicrotask(() => startRef.current?.focus());
    };
    const screen = await store.saveRecording(files.screen, "screen");
    if (!screen.ok) {
      fail(`The screen recording was not saved. ${screen.error?.message ?? "Try again."}`);
      return;
    }
    const camera = files.camera === null ? null : await store.saveRecording(files.camera, "camera");

    // The screen at the playhead where recording started.
    let snapshot = store.getState().project.snapshot;
    const placed =
      snapshot === null
        ? null
        : buildAddAssetCommands(snapshot, screen.asset.id, startUs, {
            clipId: store.newId(),
            trackId: store.newId(),
          });
    let screenClip: { trackId: string; clipId: string } | null = null;
    if (placed !== null && placed.ok) {
      let added = true;
      for (const command of placed.commands) {
        if (!(await store.dispatchCommand(command))) {
          added = false;
          break;
        }
      }
      const clip = placed.commands.at(-1);
      if (added && clip?.type === "add_clip") {
        screenClip = { trackId: placed.trackId, clipId: clip.clip.id };
      }
    }

    // The webcam on a new track above everything, in the presenter position.
    let cameraClip: { trackId: string; clipId: string } | null = null;
    snapshot = store.getState().project.snapshot;
    const variant = snapshot === null ? undefined : activeVariant(snapshot);
    if (camera?.ok === true && screenClip !== null && snapshot !== null && variant !== undefined) {
      const trackId = store.newId();
      const clipId = store.newId();
      const durationUs = Math.max(1, camera.asset.probe.durationUs);
      const order =
        variant.tracks.reduce((highest, track) => Math.max(highest, track.order), -1) + 1;
      const commands: EditCommandV1[] = [
        {
          type: "add_track",
          variantId: variant.id,
          track: { id: trackId, kind: "video", order, rippleEnabled: false },
        },
        {
          type: "add_clip",
          variantId: variant.id,
          trackId,
          clip: {
            id: clipId,
            assetId: camera.asset.id,
            timelineStartUs: startUs,
            timelineDurationUs: durationUs,
            sourceStartUs: 0,
            sourceDurationUs: durationUs,
            transform: null,
            gain: 1,
            generatedContent: null,
          },
        },
      ];
      let added = true;
      for (const command of commands) {
        if (!(await store.dispatchCommand(command))) {
          added = false;
          break;
        }
      }
      if (added) cameraClip = { trackId, clipId };
    }
    let layout = "";
    snapshot = store.getState().project.snapshot;
    if (cameraClip !== null && screenClip !== null && snapshot !== null && variant !== undefined) {
      const templateId =
        variant.aspectRatio === "16:9"
          ? "youtube_picture_in_picture"
          : variant.aspectRatio === "9:16"
            ? "tiktok_split"
            : null;
      if (templateId !== null) {
        try {
          const command = buildLayoutCommand(snapshot, variant.id, templateId, {
            main: [screenClip.clipId],
            presenter: [cameraClip.clipId],
          });
          if (await store.dispatchCommand(command)) {
            layout =
              templateId === "youtube_picture_in_picture"
                ? " The camera is in the bottom-right corner."
                : " The camera is in the bottom half.";
          }
        } catch {
          // The layout is optional: both clips are placed.
        }
      }
    }

    if (screenClip !== null) store.setSelection([screenClip]);
    store.setPlayhead(startUs);
    setState({ kind: "idle" });
    if (screenClip === null) {
      setAnnouncement(
        "The screen recording was saved in the media bin, but it could not be added to the timeline.",
      );
    } else if (files.camera !== null && cameraClip === null) {
      setAnnouncement(
        `Screen recording added at ${formatTimecode(startUs)}. The camera recording ${camera?.ok === true ? "is in the media bin; add it from there" : "could not be saved"}.`,
      );
    } else {
      setAnnouncement(`Screen recording added at ${formatTimecode(startUs)}.${layout}`);
    }
    queueMicrotask(() => startRef.current?.focus());
  }

  const busy = state.kind === "preparing" || state.kind === "saving";
  return (
    <section aria-labelledby="record-heading" className="record-panel">
      <h3 id="record-heading">Record</h3>
      <fieldset className="text-style-group">
        <legend>Screen recording</legend>
        {!access.supported ? (
          <p className="hint">
            This browser cannot record the screen. Use the OpenCut desktop app, Chrome or Edge.
          </p>
        ) : state.kind === "countdown" ? (
          <div
            className="record-live"
            onKeyDown={(event) => {
              if (event.key === "Escape") {
                event.preventDefault();
                discard();
              }
            }}
          >
            <p className="record-countdown" aria-live="assertive" data-testid="record-countdown">
              Recording starts in {state.remaining}…
            </p>
            <div className="actions">
              <button type="button" ref={stopRef} onClick={discard} aria-keyshortcuts="Escape">
                Cancel
              </button>
            </div>
          </div>
        ) : state.kind === "recording" ? (
          <div
            className="record-live"
            onKeyDown={(event) => {
              if (event.key === "Escape") {
                event.preventDefault();
                discard();
              }
            }}
          >
            <p className="voice-over-status">
              <span className="voice-over-dot" aria-hidden="true" />
              Recording <Elapsed startedAt={state.startedAt} /> from {formatTimecode(state.startUs)}
            </p>
            <p className="hint" data-testid="recording-sources">
              {[
                "Screen",
                state.session.sources.camera ? "camera" : "",
                state.session.sources.microphone ? "microphone" : "",
                state.session.sources.computerSound ? "computer sound" : "",
              ]
                .filter((part) => part !== "")
                .join(", ")}
              .
            </p>
            {state.session.sources.microphone ? <LevelMeter session={state.session} /> : null}
            {state.session.cameraStream === null ? null : (
              <CameraPreview stream={state.session.cameraStream} />
            )}
            <div className="actions">
              <button
                type="button"
                ref={stopRef}
                className="button-large"
                onClick={() => void stop()}
              >
                Stop and add
              </button>
              <button type="button" onClick={discard} aria-keyshortcuts="Escape">
                Discard
              </button>
            </div>
          </div>
        ) : (
          <>
            <div className="field field-inline">
              <input
                id={`${hintId}-camera`}
                type="checkbox"
                checked={options.camera}
                disabled={busy}
                onChange={(event) => choose("camera", event.target.checked)}
              />
              <label htmlFor={`${hintId}-camera`}>Camera</label>
            </div>
            <div className="field field-inline">
              <input
                id={`${hintId}-microphone`}
                type="checkbox"
                checked={options.microphone}
                disabled={busy}
                onChange={(event) => choose("microphone", event.target.checked)}
              />
              <label htmlFor={`${hintId}-microphone`}>Microphone</label>
            </div>
            <div className="field field-inline">
              <input
                id={`${hintId}-sound`}
                type="checkbox"
                checked={options.computerSound}
                disabled={busy}
                onChange={(event) => choose("computerSound", event.target.checked)}
              />
              <label htmlFor={`${hintId}-sound`}>Computer sound</label>
            </div>
            <div className="actions">
              <button
                type="button"
                ref={startRef}
                className="button-large"
                aria-describedby={hintId}
                disabled={busy}
                aria-busy={busy}
                onClick={() => void prepare()}
              >
                <span className="voice-over-dot" aria-hidden="true" />
                {state.kind === "preparing"
                  ? "Choose what to share…"
                  : state.kind === "saving"
                    ? "Saving the recording…"
                    : `Record screen at ${formatTimecode(playheadUs)}`}
              </button>
            </div>
            <p id={hintId} className="hint">
              You choose the screen, window or tab to record. After a {COUNTDOWN_SECONDS}-second
              countdown, recording runs until you click Stop. The recording is placed at the
              playhead and kept with this project; the camera goes in a corner.
            </p>
          </>
        )}
        {error !== null ? (
          <p role="alert" className="inline-alert">
            {error}
          </p>
        ) : null}
        <p role="status" className="visually-hidden" data-testid="record-announcement">
          {announcement}
        </p>
      </fieldset>
    </section>
  );
}
