import {
  DEFAULT_DUCKING_FADE_US,
  DEFAULT_DUCKING_LEVEL,
  MAX_CLIP_GAIN,
  type ClipV1,
  type ProjectSnapshotV1,
  type TimelineVariantV1,
} from "@opencut/contracts";
import { useId, useState } from "react";

import { LEVELLING_TARGET_LUFS, levellingGain, toDb } from "../audio/levelling.js";
import type { MicrophoneAccess } from "../audio/microphone.js";
import { activeVariant } from "../store/editor-store.js";
import { clipHasSound } from "../timeline/clip-audio.js";
import { useEditor, useEditorState } from "./editor-context.js";
import { NumberField, Toggle } from "./fields.js";
import { orderedTracks } from "../timeline/timeline-geometry.js";
import { clipName, trackLabels } from "./Timeline.js";
import { VoiceOverRecorder } from "./VoiceOverRecorder.js";

/*
 * The Audio tab: a Clip's volume, mute, and fades. Each change is one undoable edit;
 * the volume slider applies when it is let go (or with each arrow key press).
 */

const US_PER_SECOND = 1_000_000;

interface AudioSettings {
  readonly gain: number;
  readonly muted: boolean;
  readonly fadeInUs: number;
  readonly fadeOutUs: number;
}

function VolumeSlider({
  percent,
  disabled,
  onCommit,
}: {
  percent: number;
  disabled: boolean;
  onCommit: (percent: number) => void;
}) {
  const id = useId();
  const [draft, setDraft] = useState<number | null>(null);
  const commit = () => {
    if (draft !== null && draft !== percent) onCommit(draft);
    setDraft(null);
  };
  const shown = draft ?? percent;
  return (
    <div className="field audio-volume">
      <label htmlFor={id}>Volume</label>
      <input
        id={id}
        type="range"
        min={0}
        max={MAX_CLIP_GAIN * 100}
        step={1}
        value={shown}
        disabled={disabled}
        aria-valuetext={`${String(shown)}%`}
        onChange={(event) => setDraft(Number(event.target.value))}
        onPointerUp={commit}
        onKeyUp={commit}
        onBlur={commit}
      />
      <output htmlFor={id} aria-hidden="true">
        {shown}%
      </output>
    </div>
  );
}

function ClipAudioEditor({
  snapshot,
  trackId,
  clip,
}: {
  snapshot: ProjectSnapshotV1;
  trackId: string;
  clip: ClipV1;
}) {
  const { store } = useEditor();
  const current: AudioSettings = {
    gain: clip.gain ?? 1,
    muted: clip.muted === true,
    fadeInUs: clip.fadeInUs ?? 0,
    fadeOutUs: clip.fadeOutUs ?? 0,
  };
  const apply = (change: Partial<AudioSettings>) => {
    const next = { ...current, ...change };
    void store.dispatchCommand({
      type: "set_clip_audio",
      variantId: snapshot.activeVariantId,
      trackId,
      clipId: clip.id,
      ...next,
    });
  };
  const [levelling, setLevelling] = useState(false);
  const [levelError, setLevelError] = useState<string | null>(null);
  const [levelAnnouncement, setLevelAnnouncement] = useState("");
  async function level(): Promise<void> {
    setLevelling(true);
    setLevelError(null);
    setLevelAnnouncement("");
    const measured = await store.measureClipLoudness({ trackId, clipId: clip.id });
    setLevelling(false);
    if (!measured.ok) {
      setLevelError(`The volume was not levelled. ${measured.error?.message ?? "Try again."}`);
      return;
    }
    const result = levellingGain(measured.loudness);
    if (result === null) {
      setLevelError("This clip is silent, so there is nothing to level.");
      return;
    }
    apply({ gain: result.gain, muted: false });
    const percent = `${String(Math.round(result.gain * 100))}%`;
    const db = toDb(result.gain);
    const change = `${db >= 0 ? "+" : ""}${db.toFixed(1)} dB`;
    setLevelAnnouncement(
      result.limitedBy === "target"
        ? `Volume set to ${percent} (${change}). The clip now plays at about ${String(LEVELLING_TARGET_LUFS)} LUFS.`
        : result.limitedBy === "peaks"
          ? `Volume set to ${percent} (${change}). It stops short of ${String(LEVELLING_TARGET_LUFS)} LUFS so its loudest moments do not distort.`
          : `Volume set to the 400% maximum (${change}). The recording is very quiet; it is still below ${String(LEVELLING_TARGET_LUFS)} LUFS.`,
    );
  }
  const seconds = (us: number) => Math.round(us / 10_000) / 100;
  const durationSeconds = clip.timelineDurationUs / US_PER_SECOND;
  return (
    <>
      <p className="audio-clip-name">{clipName(snapshot, clip)}</p>
      <fieldset className="text-style-group">
        <legend>Level</legend>
        <VolumeSlider
          percent={Math.round(current.gain * 100)}
          disabled={current.muted}
          onCommit={(percent) => apply({ gain: percent / 100 })}
        />
        <div className="field-row">
          <NumberField
            label="Volume (%)"
            value={Math.round(current.gain * 100)}
            min={0}
            max={MAX_CLIP_GAIN * 100}
            disabled={current.muted}
            onCommit={(percent) => apply({ gain: Math.round(percent) / 100 })}
          />
          <Toggle label="Mute" checked={current.muted} onChange={(muted) => apply({ muted })} />
        </div>
        <p className="hint">100% is the file&rsquo;s own level; up to 400% makes it louder.</p>
        <div className="actions">
          <button
            type="button"
            disabled={levelling}
            aria-busy={levelling}
            onClick={() => void level()}
          >
            {levelling ? "Measuring…" : "Level volume"}
          </button>
        </div>
        <p className="hint">
          Level volume measures how loud this clip is and sets its volume so it plays at the usual
          loudness for speech online ({LEVELLING_TARGET_LUFS} LUFS), so quiet and loud recordings
          sound alike.
        </p>
        {levelError !== null ? (
          <p role="alert" className="inline-alert">
            {levelError}
          </p>
        ) : null}
        <p role="status" className="hint" data-testid="levelling-result">
          {levelAnnouncement}
        </p>
      </fieldset>
      <fieldset className="text-style-group">
        <legend>Fades</legend>
        <div className="field-row">
          <NumberField
            label="Fade in (seconds)"
            value={seconds(current.fadeInUs)}
            min={0}
            max={Math.max(0, durationSeconds - current.fadeOutUs / US_PER_SECOND)}
            step={0.1}
            onCommit={(value) => apply({ fadeInUs: Math.round(value * US_PER_SECOND) })}
          />
          <NumberField
            label="Fade out (seconds)"
            value={seconds(current.fadeOutUs)}
            min={0}
            max={Math.max(0, durationSeconds - current.fadeInUs / US_PER_SECOND)}
            step={0.1}
            onCommit={(value) => apply({ fadeOutUs: Math.round(value * US_PER_SECOND) })}
          />
        </div>
        <p className="hint">
          The sound rises from silence at the start and falls to silence at the end.
        </p>
      </fieldset>
    </>
  );
}

function DuckingEditor({ variant }: { variant: TimelineVariantV1 }) {
  const { store } = useEditor();
  const audioTracks = orderedTracks(variant).filter((track) => track.kind === "audio");
  const labels = trackLabels(orderedTracks(variant));
  const ducking = variant.ducking;
  const music = new Set(ducking?.musicTrackIds ?? []);
  const level = ducking?.level ?? DEFAULT_DUCKING_LEVEL;
  const fadeUs = ducking?.fadeUs ?? DEFAULT_DUCKING_FADE_US;
  const apply = (change: { musicTrackIds?: string[]; level?: number; fadeUs?: number }) => {
    const musicTrackIds = change.musicTrackIds ?? [...music];
    void store.dispatchCommand({
      type: "set_ducking",
      variantId: variant.id,
      ducking:
        musicTrackIds.length === 0
          ? null
          : { musicTrackIds, level: change.level ?? level, fadeUs: change.fadeUs ?? fadeUs },
    });
  };
  if (audioTracks.length === 0) return null;
  return (
    <fieldset className="text-style-group">
      <legend>Ducking</legend>
      <p className="hint">
        Lowers the music while anything else can be heard (the lesson&rsquo;s own sound, a
        voice-over), so speech stays clear. Tick the tracks that hold music.
      </p>
      {audioTracks.map((track) => (
        <Toggle
          key={track.id}
          label={`${labels.get(track.id) ?? track.id} is music`}
          checked={music.has(track.id)}
          onChange={(checked) =>
            apply({
              musicTrackIds: checked
                ? [...music, track.id]
                : [...music].filter((id) => id !== track.id),
            })
          }
        />
      ))}
      <div className="field-row">
        <NumberField
          label="Music under speech (%)"
          value={Math.round(level * 100)}
          min={0}
          max={100}
          disabled={ducking === undefined}
          onCommit={(percent) => apply({ level: Math.round(percent) / 100 })}
        />
        <NumberField
          label="Fade (seconds)"
          value={Math.round(fadeUs / 10_000) / 100}
          min={0}
          max={2}
          step={0.1}
          disabled={ducking === undefined}
          onCommit={(seconds) => apply({ fadeUs: Math.round(seconds * 1_000_000) })}
        />
      </div>
      {ducking === undefined ? null : (
        <p className="hint" data-testid="ducking-summary">
          Music goes down to {Math.round(level * 100)}% while others speak, fading over{" "}
          {Math.round(fadeUs / 10_000) / 100} s, and comes back up in pauses longer than a second.
        </p>
      )}
    </fieldset>
  );
}

export function AudioPanel({ microphone }: { microphone?: MicrophoneAccess | undefined }) {
  const snapshot = useEditorState((state) => state.project.snapshot);
  const selection = useEditorState((state) => state.selection.clips);
  const variant = activeVariant(snapshot);
  if (snapshot === null || variant === undefined) return null;
  const ref = selection.length === 1 ? selection[0] : undefined;
  const track = variant.tracks.find((item) => item.id === ref?.trackId);
  const clip = track?.clips.find((item) => item.id === ref?.clipId);
  const withSound = clip !== undefined && clipHasSound(snapshot, clip);
  return (
    <section aria-labelledby="audio-heading" className="audio-panel">
      <h3 id="audio-heading">Audio</h3>
      <VoiceOverRecorder microphone={microphone} />
      <DuckingEditor variant={variant} />
      {track !== undefined && clip !== undefined && withSound ? (
        <ClipAudioEditor
          key={`${track.id}:${clip.id}`}
          snapshot={snapshot}
          trackId={track.id}
          clip={clip}
        />
      ) : (
        <p className="hint" data-testid="audio-selection-hint">
          {clip !== undefined
            ? "This clip has no sound. Select a video or audio clip to change its volume, mute it, or fade it."
            : "Select a video or audio clip on the timeline to change its volume, mute it, or fade it in and out."}{" "}
          To add music or a recorded voice-over file, add it from the media bin. When the audio
          tracks are busy there, it goes on a new audio track and plays over everything else.
        </p>
      )}
    </section>
  );
}
