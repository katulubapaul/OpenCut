import type { TransitionV1 } from "@opencut/contracts";
import { EASING_NAMES, EASINGS } from "@opencut/motion";
import {
  fitDuration,
  MIN_TRANSITION_DURATION_US,
  searchTransitions,
  transitionKind,
  TRANSITION_GROUPS,
  type TransitionGroup,
  type TransitionKindInfo,
} from "@opencut/transitions";
import { useId, useState } from "react";

import { activeVariant } from "../store/editor-store.js";
import { orderedTracks } from "../timeline/timeline-geometry.js";
import {
  acceptsTransitions,
  describeTransition,
  placeFor,
  placeKey,
  placesAroundClip,
  recentKinds,
  rememberKind,
  samePlace,
  secondsText,
  transitionFor,
  TRANSITION_DRAG_TYPE,
  type TransitionPlace,
} from "../transitions/transition-places.js";
import { useEditor, useEditorState } from "./editor-context.js";
import { clipName, trackLabels } from "./Timeline.js";
import { TransitionThumbnail } from "./TransitionThumbnail.js";

/*
 * The Transitions tab (Requirements 1.2 to 1.4, 2.1 to 2.3, 2.5, 2.9, 3.2): choose where
 * a Transition goes (a Cut or a Clip edge, from the selected Clip or a Transition marker
 * on the Timeline), pick its kind from a searchable, grouped catalogue with animated
 * previews and recently used kinds, and set its duration, Easing, and sound. Every change
 * is one undoable command. Kinds can also be dragged onto a Cut on the Timeline.
 */

function storage(): Storage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

function KindButton({
  info,
  current,
  disabled,
  onChoose,
}: {
  info: TransitionKindInfo;
  current: boolean;
  disabled: boolean;
  onChoose: (kind: string) => void;
}) {
  const [playing, setPlaying] = useState(false);
  return (
    <li>
      <button
        type="button"
        className="transition-kind"
        aria-pressed={current}
        aria-disabled={disabled}
        draggable
        title={`${info.name}. Choose it, or drag it onto a cut on the timeline.`}
        onClick={() => {
          if (!disabled) onChoose(info.id);
        }}
        onDragStart={(event) => {
          event.dataTransfer.setData(TRANSITION_DRAG_TYPE, info.id);
          event.dataTransfer.effectAllowed = "copy";
        }}
        onPointerEnter={() => setPlaying(true)}
        onPointerLeave={() => setPlaying(false)}
        onFocus={() => setPlaying(true)}
        onBlur={() => setPlaying(false)}
      >
        <TransitionThumbnail kind={info.id} playing={playing} />
        <span className="transition-kind-name">{info.name}</span>
      </button>
    </li>
  );
}

function Picker({
  current,
  disabled,
  onChoose,
}: {
  current: string | null;
  disabled: boolean;
  onChoose: (kind: string) => void;
}) {
  const ids = { search: useId(), group: useId(), count: useId() };
  const [query, setQuery] = useState("");
  const [group, setGroup] = useState<TransitionGroup | "all">("all");
  const [recent, setRecent] = useState(() => recentKinds(storage()));
  const found = searchTransitions(query, group === "all" ? undefined : group);
  const choose = (kind: string) => {
    setRecent(rememberKind(storage(), kind));
    onChoose(kind);
  };
  const recentInfo = recent.flatMap((id) => {
    const info = transitionKind(id);
    return info === undefined ? [] : [info];
  });
  return (
    <div className="transition-picker">
      <div className="field-row">
        <div className="field">
          <label htmlFor={ids.search}>Search transitions</label>
          <input
            id={ids.search}
            type="search"
            value={query}
            placeholder="wipe, slide, circle…"
            aria-describedby={ids.count}
            onChange={(event) => setQuery(event.target.value)}
          />
        </div>
        <div className="field">
          <label htmlFor={ids.group}>Group</label>
          <select
            id={ids.group}
            value={group}
            onChange={(event) => setGroup(event.target.value as TransitionGroup | "all")}
          >
            <option value="all">All groups</option>
            {TRANSITION_GROUPS.map((item) => (
              <option key={item.id} value={item.id}>
                {item.name}
              </option>
            ))}
          </select>
        </div>
      </div>
      <p id={ids.count} className="hint" role="status" aria-live="polite">
        {found.length === 0
          ? "No transitions match."
          : `${String(found.length)} transition${found.length === 1 ? "" : "s"}.`}
      </p>
      {recentInfo.length > 0 && query === "" && group === "all" ? (
        <section aria-label="Recently used transitions" className="transition-group">
          <h5>Recently used</h5>
          <ul className="transition-grid">
            {recentInfo.map((info) => (
              <KindButton
                key={info.id}
                info={info}
                current={info.id === current}
                disabled={disabled}
                onChoose={choose}
              />
            ))}
          </ul>
        </section>
      ) : null}
      {TRANSITION_GROUPS.map((item) => {
        const kinds = found.filter((info) => info.group === item.id);
        if (kinds.length === 0) return null;
        return (
          <section key={item.id} aria-label={item.name} className="transition-group">
            <h5>{item.name}</h5>
            <ul className="transition-grid">
              {kinds.map((info) => (
                <KindButton
                  key={info.id}
                  info={info}
                  current={info.id === current}
                  disabled={disabled}
                  onChoose={choose}
                />
              ))}
            </ul>
          </section>
        );
      })}
    </div>
  );
}

/** Duration, Easing, sound, and removal of the Transition at a place. */
function Settings({
  place,
  transition,
  onChange,
  onRemove,
}: {
  place: TransitionPlace;
  transition: TransitionV1;
  onChange: (next: TransitionV1) => void;
  onRemove: () => void;
}) {
  const ids = { duration: useId(), limit: useId(), easing: useId(), sound: useId() };
  const [draft, setDraft] = useState<string | null>(null);
  const seconds = (transition.durationUs / 1_000_000).toFixed(2);
  const limited = transition.durationUs >= place.maxUs;
  function commitDuration(text: string): void {
    setDraft(null);
    const value = Number(text);
    if (!Number.isFinite(value) || value <= 0) return;
    const requested = Math.max(MIN_TRANSITION_DURATION_US, Math.round(value * 1_000_000));
    const fit = fitDuration(requested, place.maxUs);
    if (fit.durationUs !== transition.durationUs)
      onChange({ ...transition, durationUs: fit.durationUs });
  }
  return (
    <div className="transition-settings">
      <div className="field-row">
        <div className="field">
          <label htmlFor={ids.duration}>Duration (seconds)</label>
          <input
            id={ids.duration}
            type="number"
            min={MIN_TRANSITION_DURATION_US / 1_000_000}
            max={place.maxUs / 1_000_000}
            step={0.1}
            value={draft ?? seconds}
            aria-describedby={ids.limit}
            onChange={(event) => setDraft(event.target.value)}
            onBlur={(event) => commitDuration(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") commitDuration(event.currentTarget.value);
            }}
          />
        </div>
        <div className="field">
          <label htmlFor={ids.easing}>Easing</label>
          <select
            id={ids.easing}
            value={transition.easing}
            onChange={(event) =>
              onChange({ ...transition, easing: event.target.value as TransitionV1["easing"] })
            }
          >
            {EASINGS.map((easing) => (
              <option key={easing} value={easing}>
                {EASING_NAMES[easing]}
              </option>
            ))}
          </select>
        </div>
      </div>
      <p id={ids.limit} className="hint" data-testid="transition-limit">
        {limited
          ? `This is the longest possible here: ${secondsText(place.maxUs)}, limited by the media around the ${place.kind === "cut" ? "cut" : "clip"}.`
          : `Up to ${secondsText(place.maxUs)} here.`}
      </p>
      <div className="field field-inline">
        <input
          id={ids.sound}
          type="checkbox"
          checked={transition.audioCrossfade}
          onChange={(event) => onChange({ ...transition, audioCrossfade: event.target.checked })}
        />
        <label htmlFor={ids.sound}>
          {place.kind === "cut" ? "Blend the sound across the cut" : "Fade the sound too"}
        </label>
      </div>
      <div className="actions">
        <button type="button" onClick={onRemove}>
          Remove transition
        </button>
      </div>
    </div>
  );
}

export function TransitionsPanel() {
  const { store } = useEditor();
  const snapshot = useEditorState((state) => state.project.snapshot);
  const selection = useEditorState((state) => state.selection.clips);
  const target = useEditorState((state) => state.transitionTarget);
  const placeId = useId();
  const variant = activeVariant(snapshot);
  if (snapshot === null || variant === undefined) return null;
  const name = (clipId: string) => {
    const clip = variant.tracks.flatMap((track) => track.clips).find((item) => item.id === clipId);
    return clip === undefined ? "a clip" : clipName(snapshot, clip);
  };
  const labels = trackLabels(orderedTracks(variant));

  const selected = selection.length === 1 ? selection[0] : undefined;
  const around =
    selected === undefined
      ? []
      : placesAroundClip(snapshot, variant, selected.trackId, selected.clipId, name);
  const chosen = target === null ? null : placeFor(snapshot, variant, target, name);
  const places =
    chosen !== null && !around.some((place) => samePlace(place, chosen)) ? [chosen] : around;
  const place =
    (chosen !== null ? places.find((item) => samePlace(item, chosen)) : undefined) ??
    places.find((item) => item.existing !== null) ??
    places.find((item) => item.kind === "cut") ??
    places[0] ??
    null;
  const tooShort = place !== null && place.maxUs < MIN_TRANSITION_DURATION_US;

  const setTransition = (transition: TransitionV1) =>
    void store.dispatchCommand({
      type: "set_transition",
      variantId: variant.id,
      trackId:
        transition.fromClipId === null && place !== null ? place.trackId : (place?.trackId ?? ""),
      transition,
    });
  const choose = (kind: string) => {
    if (place === null || tooShort) return;
    setTransition(transitionFor(place, kind, () => store.newId()));
  };

  const selectedTrack =
    selected === undefined
      ? undefined
      : variant.tracks.find((item) => item.id === selected.trackId);

  return (
    <section aria-labelledby="transitions-heading" className="transitions-panel">
      <h3 id="transitions-heading">Transitions</h3>
      {place === null ? (
        <p className="hint" data-testid="transition-target-hint">
          {selectedTrack !== undefined && !acceptsTransitions(selectedTrack)
            ? "Transitions go on video and graphics tracks. Select a clip there."
            : "Select a clip on a video or graphics track, or a transition on the timeline, to add or change a transition. You can also drag a transition onto a cut."}
        </p>
      ) : (
        <div className="panel-card">
          <fieldset className="segmented-field">
            <legend>Where</legend>
            {places.map((item) => (
              <label key={placeKey(item)} className="segment">
                <input
                  type="radio"
                  name={placeId}
                  checked={samePlace(item, place)}
                  onChange={() => store.setTransitionTarget(item)}
                />
                {item.label}
                {item.existing === null
                  ? ""
                  : `: ${transitionKind(item.existing.kind)?.name ?? item.existing.kind}`}
              </label>
            ))}
            <p className="hint" data-testid="transition-place">
              {place.existing === null
                ? `${labels.get(place.trackId) ?? "This track"}: no transition here yet. Choose one below.`
                : describeTransition(place.existing, name)}
              {tooShort ? " These clips have no spare media here for a transition." : ""}
            </p>
          </fieldset>
          {place.existing === null ? null : (
            <Settings
              key={`${place.existing.id}:${String(place.existing.durationUs)}`}
              place={place}
              transition={place.existing}
              onChange={setTransition}
              onRemove={() =>
                void store.dispatchCommand({
                  type: "remove_transition",
                  variantId: variant.id,
                  trackId: place.trackId,
                  transitionId: place.existing?.id ?? "",
                })
              }
            />
          )}
          {place.existing !== null && place.kind === "cut" ? (
            <div className="actions">
              <button
                type="button"
                onClick={() => {
                  const existing = place.existing;
                  if (existing === null) return;
                  void store.dispatchCommand({
                    type: "apply_transition_to_track",
                    variantId: variant.id,
                    trackId: place.trackId,
                    idPrefix: store.newId().slice(0, 32),
                    kind: existing.kind,
                    durationUs: existing.durationUs,
                    easing: existing.easing,
                    audioCrossfade: existing.audioCrossfade,
                  });
                }}
              >
                Use on every cut of {labels.get(place.trackId) ?? "this track"}
              </button>
            </div>
          ) : null}
        </div>
      )}
      <Picker
        current={place?.existing?.kind ?? null}
        disabled={place === null || tooShort}
        onChoose={choose}
      />
    </section>
  );
}
