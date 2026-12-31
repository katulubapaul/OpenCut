import type { ProjectSnapshotV1, TimelineVariantV1 } from "@opencut/contracts";
import {
  buildLayoutCommand,
  flaggedRanges,
  LayoutTemplateError,
  SAFE_ZONES,
  templatesFor,
  type LayoutTemplateId,
} from "@opencut/timeline-core";
import { useId, useState } from "react";

import { activeVariant } from "../store/editor-store.js";
import { useEditor, useEditorState } from "./editor-context.js";
import { AnimationControls } from "./AnimationControls.js";
import { PlacementFields } from "./PlacementFields.js";
import { clipName, trackLabels } from "./Timeline.js";
import { formatTimecode } from "./timecode.js";

/*
 * Versions and layouts (Requirements 6.1–6.3).
 *
 * A Project can hold a horizontal (YouTube, 16:9) and a vertical (TikTok, 9:16) version
 * of the same edit. Making a version copies the current one and leaves it unchanged and
 * editable; either can be chosen for editing. Changing a version's canvas changes only
 * its frame, never timing. A Layout Template arranges the chosen clips and captions in
 * one undoable edit.
 *
 * Reframing (Requirement 6.6): the Creator designates the subject of a clip (its
 * position in the picture at the playhead). OpenCut follows it on this computer, crops
 * the clip to keep it in frame, and lists the ranges where it was lost or left the Safe
 * Zone, so the Creator can adjust them.
 */

const PLATFORM: Readonly<Record<TimelineVariantV1["aspectRatio"], string>> = {
  "16:9": "horizontal 16:9, YouTube",
  "9:16": "vertical 9:16, TikTok",
  "1:1": "square 1:1, Instagram",
  "4:5": "portrait 4:5, Instagram",
};

const RATIOS = ["16:9", "9:16", "1:1", "4:5"] as const;

/** The usual name of a new version of each shape. */
const VERSION_NAMES: Readonly<Record<TimelineVariantV1["aspectRatio"], string>> = {
  "16:9": "YouTube",
  "9:16": "TikTok",
  "1:1": "Instagram square",
  "4:5": "Instagram portrait",
};

export function variantLabel(variant: TimelineVariantV1): string {
  return variant.name ?? (variant.derivedFromVariantId === null ? "Main" : "Version");
}

function variantList(snapshot: ProjectSnapshotV1): TimelineVariantV1[] {
  return Object.values(snapshot.variants);
}

function Versions({ snapshot }: { snapshot: ProjectSnapshotV1 }) {
  const { store } = useEditor();
  const current = activeVariant(snapshot);
  const [shape, setShape] = useState<TimelineVariantV1["aspectRatio"] | null>(null);
  const [name, setName] = useState("");
  const nameId = useId();
  const shapeId = useId();
  if (current === undefined) return null;
  // By default, the first shape other than this version's.
  const other = shape ?? RATIOS.find((ratio) => ratio !== current.aspectRatio) ?? "9:16";
  const defaultName = VERSION_NAMES[other];

  return (
    <section aria-labelledby={`${nameId}-heading`} className="panel-card">
      <h4 id={`${nameId}-heading`}>Versions</h4>
      <ul aria-label="Versions" className="variant-list">
        {variantList(snapshot).map((variant) => {
          const active = variant.id === snapshot.activeVariantId;
          const source =
            variant.derivedFromVariantId === null
              ? undefined
              : snapshot.variants[variant.derivedFromVariantId];
          return (
            <li key={variant.id} data-testid={`variant-${variant.id}`} data-active={active}>
              <strong>{variantLabel(variant)}</strong> ({PLATFORM[variant.aspectRatio]})
              {source === undefined ? null : `, made from ${variantLabel(source)}`}.{" "}
              {active ? (
                <span aria-current="true">Editing this version.</span>
              ) : (
                <button
                  type="button"
                  aria-label={`Edit ${variantLabel(variant)}`}
                  onClick={() =>
                    void store.dispatchCommand({ type: "select_variant", variantId: variant.id })
                  }
                >
                  Edit this version
                </button>
              )}
            </li>
          );
        })}
      </ul>
      <form
        aria-label="Make a new version"
        onSubmit={(event) => {
          event.preventDefault();
          void store
            .dispatchCommand({
              type: "create_variant",
              sourceVariantId: current.id,
              variantId: `variant-${store.newId()}`,
              aspectRatio: other,
              name: name.trim() === "" ? defaultName : name.trim(),
            })
            .then((done) => {
              if (done) {
                setName("");
                setShape(null);
              }
            });
        }}
      >
        <div className="field">
          <label htmlFor={shapeId}>Shape of the new version</label>
          <select
            id={shapeId}
            value={other}
            onChange={(event) => setShape(event.target.value as TimelineVariantV1["aspectRatio"])}
          >
            {RATIOS.map((ratio) => (
              <option key={ratio} value={ratio}>
                {PLATFORM[ratio]}
              </option>
            ))}
          </select>
        </div>
        <div className="field">
          <label htmlFor={nameId}>Name of the new {other} version</label>
          <div className="input-with-button">
            <input
              id={nameId}
              value={name}
              maxLength={80}
              placeholder={defaultName}
              onChange={(event) => setName(event.target.value)}
            />
            <button type="submit">Make {PLATFORM[other].split(" ")[0]} version</button>
          </div>
        </div>
        <p className="hint">
          {variantLabel(current)} stays as it is and can still be edited. The new version starts
          with the same clips and timing.
        </p>
      </form>
    </section>
  );
}

function Canvas({ variant }: { variant: TimelineVariantV1 }) {
  const { store } = useEditor();
  const groupId = useId();
  return (
    <fieldset className="panel-card segmented-field">
      <legend id={groupId}>Canvas of {variantLabel(variant)}</legend>
      {RATIOS.map((ratio) => (
        <label key={ratio} className="segment">
          <input
            type="radio"
            name={`${groupId}-ratio`}
            checked={variant.aspectRatio === ratio}
            onChange={() =>
              void store.dispatchCommand({
                type: "set_aspect_ratio",
                variantId: variant.id,
                aspectRatio: ratio,
              })
            }
          />{" "}
          {PLATFORM[ratio]}{" "}
        </label>
      ))}
      <p className="hint">
        Changing the canvas changes the frame only; clip timing stays the same.
      </p>
    </fieldset>
  );
}

function Layouts({
  snapshot,
  variant,
}: {
  snapshot: ProjectSnapshotV1;
  variant: TimelineVariantV1;
}) {
  const { store } = useEditor();
  const templates = templatesFor(variant.aspectRatio);
  const [templateId, setTemplateId] = useState<LayoutTemplateId | "">("");
  const [main, setMain] = useState("");
  const [presenter, setPresenter] = useState("");
  const [captions, setCaptions] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const ids = { template: useId(), main: useId(), presenter: useId(), captions: useId() };
  const template = templates.find((item) => item.id === templateId) ?? templates[0];
  if (template === undefined) return null;

  const labels = trackLabels(variant.tracks);
  const visualClips = variant.tracks
    .filter((track) => track.kind === "video" || track.kind === "graphic")
    .flatMap((track) =>
      track.clips.map((clip) => ({
        id: clip.id,
        label: `${clipName(snapshot, clip)} (${labels.get(track.id) ?? track.kind})`,
      })),
    );
  const captionIds = variant.tracks
    .filter((track) => track.kind === "caption")
    .flatMap((track) => track.clips.map((clip) => clip.id));
  const mainId =
    main !== "" && visualClips.some((clip) => clip.id === main) ? main : (visualClips[0]?.id ?? "");
  const needsPresenter = template.roles.includes("presenter");
  const presenterId =
    presenter !== "" && presenter !== mainId && visualClips.some((clip) => clip.id === presenter)
      ? presenter
      : (visualClips.find((clip) => clip.id !== mainId)?.id ?? "");

  return (
    <form
      className="panel-card"
      aria-label="Apply a layout"
      onSubmit={(event) => {
        event.preventDefault();
        setError(null);
        try {
          const command = buildLayoutCommand(snapshot, variant.id, template.id, {
            main: mainId === "" ? [] : [mainId],
            ...(needsPresenter ? { presenter: presenterId === "" ? [] : [presenterId] } : {}),
            captions: captions ? captionIds : [],
          });
          void store.dispatchCommand(command);
        } catch (caught) {
          if (caught instanceof LayoutTemplateError) setError(caught.message);
          else throw caught;
        }
      }}
    >
      <h4>Layout</h4>
      <div className="field">
        <label htmlFor={ids.template}>Layout template</label>
        <select
          id={ids.template}
          value={template.id}
          onChange={(event) => setTemplateId(event.target.value as LayoutTemplateId)}
        >
          {templates.map((item) => (
            <option key={item.id} value={item.id}>
              {item.name}
            </option>
          ))}
        </select>
      </div>
      <p className="hint" data-testid="layout-description">
        {template.description}
      </p>
      {visualClips.length === 0 ? (
        <p>Add a video or image clip to this version to use a layout.</p>
      ) : (
        <>
          <div className="field">
            <label htmlFor={ids.main}>Main video</label>
            <select id={ids.main} value={mainId} onChange={(event) => setMain(event.target.value)}>
              {visualClips.map((clip) => (
                <option key={clip.id} value={clip.id}>
                  {clip.label}
                </option>
              ))}
            </select>
          </div>
          {needsPresenter ? (
            <>
              <div className="field">
                <label htmlFor={ids.presenter}>Presenter video</label>
                <select
                  id={ids.presenter}
                  value={presenterId}
                  onChange={(event) => setPresenter(event.target.value)}
                >
                  {visualClips
                    .filter((clip) => clip.id !== mainId)
                    .map((clip) => (
                      <option key={clip.id} value={clip.id}>
                        {clip.label}
                      </option>
                    ))}
                </select>
              </div>
            </>
          ) : null}
          <div className="field field-inline">
            <input
              id={ids.captions}
              type="checkbox"
              checked={captions}
              disabled={captionIds.length === 0}
              onChange={(event) => setCaptions(event.target.checked)}
            />
            <label htmlFor={ids.captions}>Place the captions ({captionIds.length})</label>
          </div>
          <div className="actions">
            <button type="submit">Apply layout</button>
          </div>
        </>
      )}
      {error === null ? null : <p role="alert">{error}</p>}
    </form>
  );
}

function Reframe({
  snapshot,
  variant,
}: {
  snapshot: ProjectSnapshotV1;
  variant: TimelineVariantV1;
}) {
  const { store } = useEditor();
  const playheadUs = useEditorState((state) => state.playheadUs);
  const busy = useEditorState((state) =>
    state.pendingOperations.some((item) => item.kind === "reframe"),
  );
  const [clipId, setClipId] = useState("");
  const [x, setX] = useState(50);
  const [y, setY] = useState(40);
  const ids = { clip: useId(), x: useId(), y: useId() };
  const labels = trackLabels(variant.tracks);
  const clips = variant.tracks
    .filter((track) => track.kind === "video" || track.kind === "graphic")
    .flatMap((track) =>
      track.clips
        .filter((clip) => clip.assetId !== null)
        .map((clip) => ({
          clip,
          label: `${clipName(snapshot, clip)} (${labels.get(track.id) ?? track.kind})`,
        })),
    );
  const chosen = clips.find((item) => item.clip.id === clipId) ?? clips[0];
  const flags = flaggedRanges(variant);
  const zone = SAFE_ZONES[variant.safeZonePreset];

  return (
    <section aria-label="Reframe" className="reframe panel-card">
      <h4>Keep the subject in frame</h4>
      {chosen === undefined ? (
        <p>Add a video clip to this version to reframe it.</p>
      ) : (
        <form
          aria-label="Designate the subject"
          onSubmit={(event) => {
            event.preventDefault();
            const { clip } = chosen;
            const inside =
              playheadUs >= clip.timelineStartUs &&
              playheadUs < clip.timelineStartUs + clip.timelineDurationUs;
            const atSourceUs = inside
              ? clip.sourceStartUs + (playheadUs - clip.timelineStartUs)
              : clip.sourceStartUs;
            void store.reframeClip(clip.id, { x: x / 100, y: y / 100 }, atSourceUs);
          }}
        >
          <div className="field">
            <label htmlFor={ids.clip}>Clip</label>
            <select
              id={ids.clip}
              value={chosen.clip.id}
              onChange={(event) => setClipId(event.target.value)}
            >
              {clips.map((item) => (
                <option key={item.clip.id} value={item.clip.id}>
                  {item.label}
                </option>
              ))}
            </select>
          </div>
          <div className="field-row">
            <div className="field">
              <label htmlFor={ids.x}>Subject across (%)</label>
              <input
                id={ids.x}
                type="number"
                min={0}
                max={100}
                value={x}
                onChange={(event) => setX(Math.min(100, Math.max(0, Number(event.target.value))))}
              />
            </div>
            <div className="field">
              <label htmlFor={ids.y}>Subject down (%)</label>
              <input
                id={ids.y}
                type="number"
                min={0}
                max={100}
                value={y}
                onChange={(event) => setY(Math.min(100, Math.max(0, Number(event.target.value))))}
              />
            </div>
          </div>
          <div className="actions">
            <button type="submit" disabled={busy}>
              Follow subject
            </button>
          </div>
          <p className="hint">
            Give the subject&apos;s position in the original picture at the playhead (0% is the left
            or top edge). OpenCut follows it on this computer and crops the clip to keep it inside
            the {zone.name}.
          </p>
        </form>
      )}
      {flags.length === 0 ? (
        Object.keys(variant.reframes ?? {}).length === 0 ? null : (
          <p data-testid="reframe-flags-none">The subject stays inside the safe zone everywhere.</p>
        )
      ) : (
        <ul aria-label="Ranges that need adjustment" className="reframe-flags">
          {flags.map((range) => (
            <li key={`${range.clipId}-${String(range.startUs)}`}>
              {formatTimecode(range.startUs)} to {formatTimecode(range.endUs)}:{" "}
              {range.reason === "subject_lost"
                ? "the subject was lost. Check the framing or designate it again here."
                : "the subject leaves the safe zone. Choose another layout or move the clip."}{" "}
              <button type="button" onClick={() => store.setPlayhead(range.startUs)}>
                Go to {formatTimecode(range.startUs)}
              </button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

/** Placement of the selected picture or video on a graphics Track. */
function OverlayPlacement({ variant }: { variant: TimelineVariantV1 }) {
  const selection = useEditorState((state) => state.selection.clips);
  const ref = selection.length === 1 ? selection[0] : undefined;
  const track = variant.tracks.find((item) => item.id === ref?.trackId);
  const clip = track?.clips.find((item) => item.id === ref?.clipId);
  if (ref === undefined || track?.kind !== "graphic" || clip?.assetId == null) return null;
  return (
    <div className="panel-card">
      <h4>Selected overlay</h4>
      <PlacementFields variant={variant} target={ref} />
      <AnimationControls variant={variant} target={ref} />
    </div>
  );
}

export function LayoutPanel() {
  const snapshot = useEditorState((state) => state.project.snapshot);
  const variant = activeVariant(snapshot);
  if (snapshot === null || variant === undefined) return null;
  return (
    <section aria-labelledby="layout-heading" className="layout-panel">
      <h3 id="layout-heading">Versions and layout</h3>
      <OverlayPlacement variant={variant} />
      <Versions snapshot={snapshot} />
      <Canvas variant={variant} />
      <Layouts snapshot={snapshot} variant={variant} />
      <Reframe snapshot={snapshot} variant={variant} />
    </section>
  );
}
