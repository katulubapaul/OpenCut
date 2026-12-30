import { useEffect, useId, useRef, useState } from "react";

import {
  browserMicrophone,
  MicrophoneError,
  type MicrophoneAccess,
  type MicrophoneSession,
} from "../audio/microphone.js";
import { buildAddAssetCommands } from "../timeline/timeline-edits.js";
import { useEditor, useEditorState } from "./editor-context.js";
import { Icon } from "./icons.js";
import { formatTimecode } from "./timecode.js";

/*
 * Records a voice-over at the playhead. While recording, the timeline plays (unless the
 * person turns that off), so they can speak over the video. When they stop, the sound is
 * saved in the Project and placed where recording started, on a free audio Track.
 */

type RecorderState =
  | { readonly kind: "idle" }
  | { readonly kind: "starting" }
  | {
      readonly kind: "recording";
      readonly session: MicrophoneSession;
      readonly startUs: number;
      readonly startedAt: number;
    }
  | { readonly kind: "saving" };

const PLAY_WHILE_RECORDING_KEY = "opencut.voiceOver.playTimeline";

function readPlayPreference(): boolean {
  try {
    return localStorage.getItem(PLAY_WHILE_RECORDING_KEY) !== "false";
  } catch {
    return true;
  }
}

function LevelMeter({ session }: { session: MicrophoneSession }) {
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

function Elapsed({ startedAt }: { startedAt: number }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 250);
    return () => clearInterval(timer);
  }, []);
  const seconds = Math.max(0, Math.floor((now - startedAt) / 1000));
  return (
    <span className="voice-over-elapsed">
      {Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, "0")}
    </span>
  );
}

export function VoiceOverRecorder({ microphone }: { microphone?: MicrophoneAccess | undefined }) {
  const { store } = useEditor();
  const playheadUs = useEditorState((state) => state.playheadUs);
  const access = useRef<MicrophoneAccess>(microphone ?? browserMicrophone()).current;
  const [state, setState] = useState<RecorderState>({ kind: "idle" });
  const [error, setError] = useState<string | null>(null);
  const [announcement, setAnnouncement] = useState("");
  const [playTimeline, setPlayTimeline] = useState(readPlayPreference);
  const stopRef = useRef<HTMLButtonElement>(null);
  const recordRef = useRef<HTMLButtonElement>(null);
  const playId = useId();
  const hintId = useId();
  const current = useRef(state);
  current.current = state;

  // Leaving the tab or the Project while recording throws the recording away.
  useEffect(
    () => () => {
      const latest = current.current;
      if (latest.kind === "recording") latest.session.cancel();
    },
    [],
  );

  useEffect(() => {
    if (state.kind === "recording") stopRef.current?.focus();
  }, [state.kind]);

  async function start(): Promise<void> {
    setError(null);
    setAnnouncement("");
    setState({ kind: "starting" });
    let session: MicrophoneSession;
    try {
      session = await access.start();
    } catch (failure) {
      setState({ kind: "idle" });
      setError(
        failure instanceof MicrophoneError
          ? failure.message
          : "Recording could not start. Try again.",
      );
      return;
    }
    const startUs = store.getState().playheadUs;
    setState({ kind: "recording", session, startUs, startedAt: Date.now() });
    setAnnouncement(`Recording from ${formatTimecode(startUs)}.`);
    if (playTimeline) store.setPreviewStatus("playing");
  }

  function pausePreview(): void {
    if (store.getState().preview.status === "playing") store.setPreviewStatus("paused");
  }

  function discard(): void {
    if (state.kind !== "recording") return;
    state.session.cancel();
    pausePreview();
    store.setPlayhead(state.startUs);
    setState({ kind: "idle" });
    setAnnouncement("The recording was discarded.");
    queueMicrotask(() => recordRef.current?.focus());
  }

  async function stop(): Promise<void> {
    if (state.kind !== "recording") return;
    const { session, startUs } = state;
    pausePreview();
    setState({ kind: "saving" });
    setAnnouncement("Saving the recording…");
    const recording = await session.stop();
    const saved = await store.saveRecording(recording);
    if (!saved.ok) {
      setState({ kind: "idle" });
      setAnnouncement("");
      setError(`The recording was not saved. ${saved.error?.message ?? "Try again."}`);
      queueMicrotask(() => recordRef.current?.focus());
      return;
    }
    const snapshot = store.getState().project.snapshot;
    const placed =
      snapshot === null
        ? null
        : buildAddAssetCommands(snapshot, saved.asset.id, startUs, {
            clipId: store.newId(),
            trackId: store.newId(),
          });
    let added = false;
    if (placed !== null && placed.ok) {
      added = true;
      for (const command of placed.commands) {
        if (!(await store.dispatchCommand(command))) {
          added = false;
          break;
        }
      }
      const clip = placed.commands.at(-1);
      if (added && clip?.type === "add_clip") {
        store.setSelection([{ trackId: placed.trackId, clipId: clip.clip.id }]);
      }
    }
    store.setPlayhead(startUs);
    setState({ kind: "idle" });
    setAnnouncement(
      added
        ? `Voice-over added at ${formatTimecode(startUs)}.`
        : "The recording was saved in the media bin, but it could not be added to the timeline.",
    );
    queueMicrotask(() => recordRef.current?.focus());
  }

  return (
    <fieldset className="text-style-group voice-over">
      <legend>Voice-over</legend>
      {!access.supported ? (
        <p className="hint">
          This browser cannot record sound. Use the OpenCut desktop app or Chrome.
        </p>
      ) : state.kind === "recording" ? (
        <div
          className="voice-over-live"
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
          <LevelMeter session={state.session} />
          <div className="actions">
            <button
              type="button"
              ref={stopRef}
              className="button-large"
              onClick={() => void stop()}
            >
              <Icon name="pause" />
              Stop and add
            </button>
            <button type="button" onClick={discard} aria-keyshortcuts="Escape">
              Discard
            </button>
          </div>
        </div>
      ) : (
        <>
          <div className="actions">
            <button
              type="button"
              ref={recordRef}
              className="button-large"
              aria-describedby={hintId}
              disabled={state.kind !== "idle"}
              aria-busy={state.kind !== "idle"}
              onClick={() => void start()}
            >
              <span className="voice-over-dot" aria-hidden="true" />
              {state.kind === "starting"
                ? "Starting the microphone…"
                : state.kind === "saving"
                  ? "Saving the recording…"
                  : `Record at ${formatTimecode(playheadUs)}`}
            </button>
          </div>
          <div className="field field-inline">
            <input
              id={playId}
              type="checkbox"
              checked={playTimeline}
              disabled={state.kind !== "idle"}
              onChange={(event) => {
                setPlayTimeline(event.target.checked);
                try {
                  localStorage.setItem(PLAY_WHILE_RECORDING_KEY, String(event.target.checked));
                } catch {
                  // The choice is not kept; recording still works.
                }
              }}
            />
            <label htmlFor={playId}>Play the timeline while recording</label>
          </div>
          <p id={hintId} className="hint">
            Recording starts at the playhead. Use headphones, so the microphone does not pick up the
            timeline&rsquo;s sound. The recording is kept with this project.
          </p>
        </>
      )}
      {error !== null ? (
        <p role="alert" className="inline-alert">
          {error}
        </p>
      ) : null}
      <p role="status" className="visually-hidden">
        {announcement}
      </p>
    </fieldset>
  );
}
