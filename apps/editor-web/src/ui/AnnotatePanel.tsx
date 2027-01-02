import {
  answerLetter,
  MAX_CARD_ITEM,
  MAX_CARD_ITEMS,
  MAX_CARD_TITLE,
  type CardSettings,
  type EditCommandV1,
  type ProjectSnapshotV1,
  ANNOTATION_SHAPES,
  annotationSettings,
  MAX_ANNOTATION_STROKE_PX,
  CODE_LANGUAGE_NAMES,
  CODE_LANGUAGES,
  formatLineRanges,
  MAX_CODE_CHARS,
  MAX_CODE_LINES,
  MAX_KEYS_LABEL,
  parseLineRanges,
  shortcutFromKeyboard,
  type CodeLanguage,
  type CodeSettings,
  type AnnotationSettings,
  type AnnotationShape,
} from "@opencut/contracts";
import {
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from "react";

import { activeVariant, type ClipRef } from "../store/editor-store.js";
import { buildAddAnnotation } from "../timeline/timeline-edits.js";
import { useEditor, useEditorState } from "./editor-context.js";
import { NumberField } from "./fields.js";
import { ANNOTATION_NAMES, CARD_NAMES } from "./Timeline.js";

/*
 * The Annotate tab: arrows, boxes, circles, highlighter marks, spotlights, numbered step
 * badges, keyboard shortcuts, click ripples and code callouts, to point at things in a
 * lesson. Add one at the playhead, then drag its two
 * handles (or the shape itself) on the paused Preview, and choose its colour, line and
 * label, and whether it fades in and out. An arrow draws itself from its tail in a
 * moment. Each change is one undoable edit.
 */

/** How long an annotation's fade in or out lasts. */
export const ANNOTATION_FADE_US = 300_000;

const SWATCHES: readonly { readonly color: string; readonly name: string }[] = [
  { color: "#ff5722", name: "Orange red" },
  { color: "#e53935", name: "Red" },
  { color: "#ffeb3b", name: "Yellow" },
  { color: "#43a047", name: "Green" },
  { color: "#3d5afe", name: "Blue" },
  { color: "#ffffff", name: "White" },
  { color: "#000000", name: "Black" },
];

const ADD_LABELS: Readonly<Record<AnnotationShape, string>> = {
  arrow: "Arrow",
  box: "Box",
  circle: "Circle",
  highlight: "Highlight",
  spotlight: "Spotlight",
  step: "Step number",
  keys: "Keys",
  click: "Click",
  code: "Code",
  card: "Card",
};

const HINTS: Readonly<Record<AnnotationShape, string>> = {
  arrow: "Drag the round handle at the tail and the one at the tip.",
  box: "Drag the corner handles, or the box itself.",
  circle: "Drag the corner handles of the oval's frame, or the oval itself.",
  highlight: "Drag the corner handles over the words to mark.",
  spotlight: "Everything outside the oval is dimmed. Drag its corner handles.",
  step: "Drag the badge where the step happens. Its number is below.",
  keys: "The keys are centred in the frame, and its height sets their size. Drag its corner handles, or the keys themselves.",
  click: "A dot and a ripple show where you clicked. Drag the circle onto the button or link.",
  card: "The card fills the picture and pauses the lesson while it shows. Trim it on the Timeline to change how long.",
  code: "The code is drawn as large as fits in the frame, and the panel is as tall as the code. Drag the corner handles to size the frame, or the frame to move it.",
};

/** The selected annotation, if exactly one clip is selected and it is an annotation. */
function useSelectedAnnotation() {
  const snapshot = useEditorState((state) => state.project.snapshot);
  const selection = useEditorState((state) => state.selection.clips);
  const variant = activeVariant(snapshot);
  const ref = selection.length === 1 ? selection[0] : undefined;
  const clip = variant?.tracks
    .find((track) => track.id === ref?.trackId)
    ?.clips.find((item) => item.id === ref?.clipId);
  const content = clip?.generatedContent?.type === "annotation" ? clip.generatedContent : null;
  return variant === undefined || ref === undefined || clip === undefined || content === null
    ? null
    : { variantId: variant.id, trackId: ref.trackId, clip, settings: annotationSettings(content) };
}

function useUpdate(selected: NonNullable<ReturnType<typeof useSelectedAnnotation>>) {
  const { store } = useEditor();
  return (change: Partial<AnnotationSettings>) =>
    void store.dispatchCommand({
      type: "update_annotation",
      variantId: selected.variantId,
      trackId: selected.trackId,
      clipId: selected.clip.id,
      ...selected.settings,
      ...change,
    });
}

function AnnotationEditor({
  selected,
}: {
  selected: NonNullable<ReturnType<typeof useSelectedAnnotation>>;
}) {
  const apply = useUpdate(selected);
  const { settings } = selected;
  const colorId = useId();
  const labelId = useId();
  const [label, setLabel] = useState(settings.label);
  const { store } = useEditor();
  const animation = selected.clip.animation ?? null;
  const fade = (side: "in" | "out", on: boolean) =>
    void store.dispatchCommand({
      type: "set_clip_animation",
      variantId: selected.variantId,
      trackId: selected.trackId,
      clipId: selected.clip.id,
      animation: {
        in: animation?.in ?? null,
        out: animation?.out ?? null,
        emphasis: animation?.emphasis ?? null,
        keyframes: animation?.keyframes ?? [],
        [side]: on ? { preset: "fade", durationUs: ANNOTATION_FADE_US, easing: "ease_out" } : null,
      },
    });
  const fadeInId = useId();
  const fadeOutId = useId();
  return (
    <>
      <fieldset className="text-style-group">
        <legend>
          {settings.card === undefined
            ? ANNOTATION_NAMES[settings.shape]
            : CARD_NAMES[settings.card.kind]}
        </legend>
        <p className="hint" data-testid="annotation-hint">
          {HINTS[settings.shape]}
        </p>
        {settings.shape === "spotlight" ? null : (
          <>
            <div className="annotation-swatches" role="group" aria-label="Colour">
              {SWATCHES.map((swatch) => (
                <button
                  key={swatch.color}
                  type="button"
                  className="annotation-swatch"
                  aria-label={swatch.name}
                  aria-pressed={settings.color.toLowerCase() === swatch.color}
                  style={{ background: swatch.color }}
                  onClick={() => apply({ color: swatch.color })}
                />
              ))}
            </div>
            <div className="field field-inline">
              <input
                id={colorId}
                type="color"
                value={settings.color}
                onChange={(event) => apply({ color: event.target.value })}
              />
              <label htmlFor={colorId}>Other colour</label>
            </div>
          </>
        )}
        {settings.shape === "keys" ? (
          <KeysField keys={settings.label} onChange={(label) => apply({ label })} />
        ) : null}
        {settings.card !== undefined ? (
          <CardFields card={settings.card} onChange={(card) => apply({ card })} />
        ) : null}
        {settings.code !== undefined ? (
          <CodeFields code={settings.code} onChange={(code) => apply({ code })} />
        ) : null}
        {settings.shape === "arrow" ||
        settings.shape === "box" ||
        settings.shape === "circle" ||
        settings.shape === "click" ? (
          <NumberField
            label="Line width (pixels)"
            value={settings.strokeWidthPx}
            min={1}
            max={MAX_ANNOTATION_STROKE_PX}
            onCommit={(strokeWidthPx) => apply({ strokeWidthPx })}
          />
        ) : null}
        {settings.shape === "step" ? (
          <div className="field">
            <label htmlFor={labelId}>Number or letter</label>
            <input
              id={labelId}
              value={label}
              maxLength={3}
              onChange={(event) => setLabel(event.target.value)}
              onBlur={() => {
                if (label.trim() !== settings.label) apply({ label: label.trim() });
              }}
              onKeyDown={(event) => {
                if (event.key === "Enter") event.currentTarget.blur();
              }}
            />
          </div>
        ) : null}
        <div className="field field-inline">
          <input
            id={fadeInId}
            type="checkbox"
            checked={animation?.in != null}
            onChange={(event) => fade("in", event.target.checked)}
          />
          <label htmlFor={fadeInId}>Fade in</label>
        </div>
        <div className="field field-inline">
          <input
            id={fadeOutId}
            type="checkbox"
            checked={animation?.out != null}
            onChange={(event) => fade("out", event.target.checked)}
          />
          <label htmlFor={fadeOutId}>Fade out</label>
        </div>
        <p className="hint">Trim it on the Timeline to set how long it shows.</p>
      </fieldset>
    </>
  );
}

/**
 * A code callout's code (pasted), language, highlighted lines ("2, 4-6"), theme and line
 * numbers. Text fields apply when they lose focus, so each change is one undoable edit.
 */
function CodeFields({
  code,
  onChange,
}: {
  code: CodeSettings;
  onChange: (code: CodeSettings) => void;
}) {
  const [text, setText] = useState(code.text);
  const [lines, setLines] = useState(formatLineRanges(code.highlightLines));
  const codeRef = useRef<HTMLTextAreaElement>(null);
  // Where the cursor goes after an indent, set as soon as React has put the new text in,
  // before the next key is typed.
  const caret = useRef<number | null>(null);
  useLayoutEffect(() => {
    const input = codeRef.current;
    if (caret.current === null || input === null) return;
    input.selectionStart = caret.current;
    input.selectionEnd = caret.current;
    caret.current = null;
  }, [text]);
  const codeId = useId();
  const codeHintId = useId();
  const languageId = useId();
  const linesId = useId();
  const linesHintId = useId();
  const themeId = useId();
  const numbersId = useId();
  const count = text.split(/\r?\n/).length;
  const tooLong = count > MAX_CODE_LINES;
  return (
    <>
      <div className="field">
        <label htmlFor={codeId}>Code</label>
        <textarea
          ref={codeRef}
          id={codeId}
          className="code-input"
          rows={8}
          value={text}
          maxLength={MAX_CODE_CHARS}
          spellCheck={false}
          aria-describedby={codeHintId}
          aria-invalid={tooLong}
          onChange={(event) => setText(event.target.value)}
          onKeyDown={(event) => {
            // Tab indents, as in a code editor; Escape then Tab leaves the field.
            if (event.key === "Tab" && !event.shiftKey && !event.ctrlKey && !event.altKey) {
              const input = event.currentTarget;
              if (input.dataset["escaped"] === "true") return;
              event.preventDefault();
              const { selectionStart, selectionEnd, value } = input;
              caret.current = selectionStart + 4;
              setText(`${value.slice(0, selectionStart)}    ${value.slice(selectionEnd)}`);
            }
            event.currentTarget.dataset["escaped"] = String(event.key === "Escape");
          }}
          onBlur={() => {
            if (tooLong) return;
            if (text !== code.text) onChange({ ...code, text });
          }}
        />
        <p id={codeHintId} className={tooLong ? "inline-alert" : "hint"}>
          {tooLong
            ? `A callout shows up to ${String(MAX_CODE_LINES)} lines; this has ${String(count)}. Split it into two callouts.`
            : "Paste the code. Tab indents; press Escape, then Tab, to leave the box."}
        </p>
      </div>
      <div className="field">
        <label htmlFor={languageId}>Language</label>
        <select
          id={languageId}
          value={code.language}
          onChange={(event) => onChange({ ...code, language: event.target.value as CodeLanguage })}
        >
          {CODE_LANGUAGES.map((language) => (
            <option key={language} value={language}>
              {CODE_LANGUAGE_NAMES[language]}
            </option>
          ))}
        </select>
      </div>
      <div className="field">
        <label htmlFor={linesId}>Highlight lines</label>
        <input
          id={linesId}
          value={lines}
          inputMode="numeric"
          aria-describedby={linesHintId}
          onChange={(event) => setLines(event.target.value)}
          onBlur={() => {
            const parsed = parseLineRanges(lines);
            setLines(formatLineRanges(parsed));
            if (formatLineRanges(parsed) !== formatLineRanges(code.highlightLines)) {
              onChange({ ...code, highlightLines: parsed });
            }
          }}
          onKeyDown={(event) => {
            if (event.key === "Enter") event.currentTarget.blur();
          }}
        />
        <p id={linesHintId} className="hint">
          For example 2, 4-6. The other lines are dimmed. Leave it empty to show all lines alike.
          The colour above is the highlight colour.
        </p>
      </div>
      <div className="field">
        <label htmlFor={themeId}>Theme</label>
        <select
          id={themeId}
          value={code.theme}
          onChange={(event) =>
            onChange({ ...code, theme: event.target.value === "light" ? "light" : "dark" })
          }
        >
          <option value="dark">Dark</option>
          <option value="light">Light</option>
        </select>
      </div>
      <div className="field field-inline">
        <input
          id={numbersId}
          type="checkbox"
          checked={code.lineNumbers}
          onChange={(event) => onChange({ ...code, lineNumbers: event.target.checked })}
        />
        <label htmlFor={numbersId}>Line numbers</label>
      </div>
    </>
  );
}

/**
 * The keys of a shortcut: typed ("Ctrl + Shift + P"), or pressed while "Press the keys"
 * listens. Listening keeps the keys from reaching the editor's own shortcuts.
 */
function KeysField({ keys, onChange }: { keys: string; onChange: (keys: string) => void }) {
  const { isApple } = useEditor();
  const [text, setText] = useState(keys);
  const [listening, setListening] = useState(false);
  const keysId = useId();
  const hintId = useId();
  const commit = (value: string) => {
    const trimmed = value.trim();
    if (trimmed.length > 0 && trimmed !== keys) onChange(trimmed);
    else setText(keys);
  };
  return (
    <>
      <div className="field">
        <label htmlFor={keysId}>Keys</label>
        <input
          id={keysId}
          value={text}
          maxLength={MAX_KEYS_LABEL}
          spellCheck={false}
          aria-describedby={hintId}
          onChange={(event) => setText(event.target.value)}
          onBlur={() => commit(text)}
          onKeyDown={(event) => {
            if (event.key === "Enter") event.currentTarget.blur();
          }}
        />
        <p id={hintId} className="hint">
          Put + between keys, for example Ctrl + Shift + P.
        </p>
      </div>
      <button
        type="button"
        aria-pressed={listening}
        className={listening ? "button-primary" : undefined}
        onClick={() => setListening((now) => !now)}
        onBlur={() => setListening(false)}
        onKeyDown={(event) => {
          if (!listening) return;
          // Tab still moves on, so the keyboard never gets stuck here.
          if (event.key === "Tab" && !event.ctrlKey && !event.altKey && !event.metaKey) {
            return;
          }
          event.preventDefault();
          event.stopPropagation();
          const pressed = shortcutFromKeyboard(event, isApple);
          if (pressed === null) return;
          setListening(false);
          setText(pressed);
          if (pressed !== keys) onChange(pressed);
        }}
      >
        {listening ? "Press the shortcut now…" : "Press the keys"}
      </button>
    </>
  );
}

/** A card's title, its lines, and a quiz's right answer. Text applies when it loses focus. */
function CardFields({
  card,
  onChange,
}: {
  card: CardSettings;
  onChange: (card: CardSettings) => void;
}) {
  const [title, setTitle] = useState(card.title);
  const [items, setItems] = useState(card.items.join("\n"));
  const titleId = useId();
  const itemsId = useId();
  const answerId = useId();
  const itemsLabel = card.kind === "quiz" ? "Answers" : card.kind === "pause" ? "Task" : "Points";
  const lines = (text: string) =>
    text
      .split(/\r?\n/)
      .map((line) => line.trim().slice(0, MAX_CARD_ITEM))
      .filter((line) => line !== "")
      .slice(0, MAX_CARD_ITEMS);
  return (
    <>
      <div className="field">
        <label htmlFor={titleId}>{card.kind === "quiz" ? "Question" : "Title"}</label>
        <input
          id={titleId}
          value={title}
          maxLength={MAX_CARD_TITLE}
          onChange={(event) => setTitle(event.target.value)}
          onBlur={() => {
            if (title.trim() !== card.title) onChange({ ...card, title: title.trim() });
          }}
          onKeyDown={(event) => {
            if (event.key === "Enter") event.currentTarget.blur();
          }}
        />
      </div>
      <div className="field">
        <label htmlFor={itemsId}>{itemsLabel}</label>
        <textarea
          id={itemsId}
          rows={Math.max(3, card.items.length + 1)}
          value={items}
          onChange={(event) => setItems(event.target.value)}
          onBlur={() => {
            const next = lines(items);
            setItems(next.join("\n"));
            if (next.join("\n") === card.items.join("\n")) return;
            const answer =
              card.kind === "quiz"
                ? Math.min(card.answer ?? 0, Math.max(0, next.length - 1))
                : null;
            if (card.kind === "quiz" && next.length === 0) return;
            onChange({ ...card, items: next, answer });
          }}
        />
        <p className="hint">One per line, up to {MAX_CARD_ITEMS}.</p>
      </div>
      {card.kind === "quiz" ? (
        <div className="field">
          <label htmlFor={answerId}>Right answer</label>
          <select
            id={answerId}
            value={card.answer ?? 0}
            onChange={(event) => onChange({ ...card, answer: Number(event.target.value) })}
          >
            {card.items.map((item, index) => (
              <option key={`${String(index)}-${item}`} value={index}>
                {answerLetter(index)}: {item}
              </option>
            ))}
          </select>
          <p className="hint">It is shown in the card&rsquo;s last seconds.</p>
        </div>
      ) : null}
    </>
  );
}

/**
 * Cards that pause the lesson at the playhead, and a lesson template: goals before the
 * lesson, a recap and a quiz after it. Each is one or a few undoable edits.
 */
function LessonCards({ onError }: { onError: (message: string | null) => void }) {
  const { store } = useEditor();
  async function run(
    build: (
      snapshot: ProjectSnapshotV1,
      atUs: number,
      newId: () => string,
    ) => Promise<
      { ok: true; commands: EditCommandV1[]; cards: ClipRef[] } | { ok: false; reason: string }
    >,
  ): Promise<void> {
    onError(null);
    const snapshot = store.getState().project.snapshot;
    if (snapshot === null) return;
    const result = await build(snapshot, store.getState().playheadUs, () => store.newId());
    if (!result.ok) {
      onError(result.reason);
      return;
    }
    for (const command of result.commands) {
      if (!(await store.dispatchCommand(command))) return;
    }
    const first = result.cards[0];
    if (first !== undefined) {
      store.setSelection([first]);
      const clip = activeVariant(store.getState().project.snapshot)
        ?.tracks.find((track) => track.id === first.trackId)
        ?.clips.find((item) => item.id === first.clipId);
      if (clip !== undefined) store.setPlayhead(clip.timelineStartUs);
    }
  }
  const insert = (kind: "pause" | "quiz" | "goals" | "recap") =>
    void run(async (snapshot, atUs, newId) => {
      const cards = await import("../timeline/lesson-cards.js");
      return cards.buildInsertCard(snapshot, cards.NEW_CARDS[kind], atUs, newId);
    });
  return (
    <div className="lesson-cards" role="group" aria-label="Lesson cards">
      <p className="hint">
        Cards fill the picture and pause the lesson at the playhead: everything after moves later.
        The lesson template adds learning goals before the lesson, and a recap and a quiz after it.
      </p>
      <div className="actions">
        <button type="button" onClick={() => insert("pause")}>
          Pause and try
        </button>
        <button type="button" onClick={() => insert("quiz")}>
          Quiz
        </button>
        <button type="button" onClick={() => insert("goals")}>
          List
        </button>
        <button
          type="button"
          onClick={() =>
            void run(async (snapshot, _atUs, newId) =>
              (await import("../timeline/lesson-cards.js")).buildLessonTemplate(snapshot, newId),
            )
          }
        >
          Lesson template
        </button>
      </div>
    </div>
  );
}

export function AnnotatePanel() {
  const { store } = useEditor();
  const selected = useSelectedAnnotation();
  const [error, setError] = useState<string | null>(null);

  async function add(shape: AnnotationShape): Promise<void> {
    setError(null);
    const current = store.getState().project.snapshot;
    if (current === null) return;
    const result = buildAddAnnotation(current, shape, store.getState().playheadUs, {
      clipId: store.newId(),
      trackId: store.newId(),
    });
    if (!result.ok) {
      setError(result.reason);
      return;
    }
    for (const command of result.commands) {
      if (!(await store.dispatchCommand(command))) return;
    }
    const added = result.commands.at(-1);
    if (added?.type === "add_clip") {
      store.setSelection([{ trackId: result.trackId, clipId: added.clip.id }]);
    }
  }

  return (
    <section aria-labelledby="annotate-heading" className="annotate-panel">
      <h3 id="annotate-heading">Annotate</h3>
      <div className="annotation-shapes" role="group" aria-label="Add at the playhead">
        {ANNOTATION_SHAPES.filter((shape) => shape !== "card").map((shape) => (
          <button key={shape} type="button" onClick={() => void add(shape)}>
            <span className={`annotation-icon annotation-icon-${shape}`} aria-hidden="true" />
            {ADD_LABELS[shape]}
          </button>
        ))}
      </div>
      <LessonCards onError={setError} />
      {error !== null ? (
        <p role="alert" className="inline-alert">
          {error}
        </p>
      ) : null}
      {selected !== null ? (
        <AnnotationEditor key={`${selected.trackId}:${selected.clip.id}`} selected={selected} />
      ) : (
        <p className="hint" data-testid="annotate-selection-hint">
          Point at things in your lesson: add an arrow, a box, a circle, a highlight, a spotlight, a
          numbered step, the keys of a shortcut, a click or a block of code at the playhead, then
          drag it into place on the Preview. Select an annotation on the Timeline to change it.
        </p>
      )}
    </section>
  );
}

type Handle = "start" | "end" | "body";

/**
 * Handles of the selected annotation on the paused Preview: one at each of its two
 * points, and the shape itself, which moves both.
 */
export function AnnotationHandles() {
  const selected = useSelectedAnnotation();
  const playheadUs = useEditorState((state) => state.playheadUs);
  const playing = useEditorState((state) => state.preview.status === "playing");
  const [draft, setDraft] = useState<AnnotationSettings | null>(null);
  const drag = useRef<{ handle: Handle; x: number; y: number; from: AnnotationSettings } | null>(
    null,
  );
  const apply = useUpdateOrNull(selected);
  if (selected === null || playing || apply === null) return null;
  const { clip } = selected;
  if (
    playheadUs < clip.timelineStartUs ||
    playheadUs >= clip.timelineStartUs + clip.timelineDurationUs
  ) {
    return null;
  }
  const shown = draft ?? selected.settings;
  const clamp = (value: number) => Math.min(1.5, Math.max(-0.5, value));
  const begin = (handle: Handle) => (event: ReactPointerEvent<HTMLElement>) => {
    event.preventDefault();
    event.stopPropagation();
    event.currentTarget.setPointerCapture?.(event.pointerId);
    drag.current = { handle, x: event.clientX, y: event.clientY, from: shown };
  };
  const move = (event: ReactPointerEvent<HTMLElement>) => {
    const current = drag.current;
    const box = event.currentTarget.closest(".annotation-handles")?.getBoundingClientRect();
    if (current === null || box === undefined || box.width === 0 || box.height === 0) return;
    const dx = (event.clientX - current.x) / box.width;
    const dy = (event.clientY - current.y) / box.height;
    const { from } = current;
    const round = (value: number) => Math.round(clamp(value) * 1000) / 1000;
    setDraft({
      ...from,
      ...(current.handle !== "end" ? { x1: round(from.x1 + dx), y1: round(from.y1 + dy) } : {}),
      ...(current.handle !== "start" ? { x2: round(from.x2 + dx), y2: round(from.y2 + dy) } : {}),
    });
  };
  const end = () => {
    const changed = draft;
    drag.current = null;
    setDraft(null);
    if (changed !== null) apply(changed);
  };
  const left = Math.min(shown.x1, shown.x2);
  const top = Math.min(shown.y1, shown.y2);
  const percent = (value: number) => `${String(value * 100)}%`;
  const handle = (name: "start" | "end", x: number, y: number, label: string) => (
    <span
      className="annotation-handle"
      data-testid={`annotation-handle-${name}`}
      title={label}
      style={{ left: percent(x), top: percent(y) }}
      onPointerDown={begin(name)}
      onPointerMove={move}
      onPointerUp={end}
    />
  );
  return (
    <div className="annotation-handles" aria-hidden="true">
      {shown.shape === "arrow" ? (
        // A guide from tail to tip: at its start an arrow has not drawn itself yet.
        <svg className="annotation-guide" viewBox="0 0 100 100" preserveAspectRatio="none">
          <line
            x1={shown.x1 * 100}
            y1={shown.y1 * 100}
            x2={shown.x2 * 100}
            y2={shown.y2 * 100}
            vectorEffect="non-scaling-stroke"
          />
        </svg>
      ) : (
        <span
          className="annotation-body"
          data-testid="annotation-body"
          title="Drag to move"
          style={{
            left: percent(left),
            top: percent(top),
            width: percent(Math.abs(shown.x2 - shown.x1)),
            height: percent(Math.abs(shown.y2 - shown.y1)),
          }}
          onPointerDown={begin("body")}
          onPointerMove={move}
          onPointerUp={end}
        />
      )}
      {handle("start", shown.x1, shown.y1, shown.shape === "arrow" ? "Tail" : "Corner")}
      {handle("end", shown.x2, shown.y2, shown.shape === "arrow" ? "Tip" : "Corner")}
    </div>
  );
}

function useUpdateOrNull(selected: ReturnType<typeof useSelectedAnnotation>) {
  const { store } = useEditor();
  if (selected === null) return null;
  return (settings: AnnotationSettings) =>
    void store.dispatchCommand({
      type: "update_annotation",
      variantId: selected.variantId,
      trackId: selected.trackId,
      clipId: selected.clip.id,
      ...settings,
    });
}
