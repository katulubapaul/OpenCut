import { MAX_EQUATION_LATEX, type ClipV1 } from "@opencut/contracts";
import { useId, useState } from "react";

import type { ClipRef } from "../store/editor-store.js";
import { useEditor } from "./editor-context.js";

/*
 * Maths equations, in the Text tab: LaTeX such as \frac{1}{2} = \frac{2}{4} is typeset on
 * this computer (MathJax) into a sharp picture, put at the playhead above the video. With
 * an equation selected, its LaTeX can be changed; the picture is made again in place.
 */

const EXAMPLES: readonly { readonly name: string; readonly latex: string }[] = [
  { name: "Fraction", latex: "\\frac{1}{2} = \\frac{2}{4}" },
  { name: "Quadratic formula", latex: "x = \\frac{-b \\pm \\sqrt{b^2 - 4ac}}{2a}" },
  { name: "Sum", latex: "\\sum_{k=1}^{n} k = \\frac{n(n+1)}{2}" },
  { name: "Integral", latex: "\\int_0^1 x^2 \\, dx = \\frac{1}{3}" },
];

export function EquationEditor({ target }: { target: { ref: ClipRef; clip: ClipV1 } | null }) {
  const { store } = useEditor();
  const equation = target?.clip.equation;
  const [latex, setLatex] = useState(equation?.latex ?? EXAMPLES[0]!.latex);
  const [color, setColor] = useState(equation?.color ?? "#ffffff");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const latexId = useId();
  const colorId = useId();
  const hintId = useId();
  const editing = target !== null && equation !== undefined;

  async function save(): Promise<void> {
    if (latex.trim() === "") return;
    setBusy(true);
    setError(null);
    const result = await store.saveEquation(latex.trim(), color, editing ? target.ref : undefined);
    setBusy(false);
    if (!result.ok) {
      setError(result.error?.message ?? "The equation was not made. Try again.");
      return;
    }
  }

  return (
    <fieldset className="text-style-group equation-editor" aria-busy={busy}>
      <legend>{editing ? "Equation" : "Maths equation"}</legend>
      <div className="field">
        <label htmlFor={latexId}>LaTeX</label>
        <textarea
          id={latexId}
          className="code-input"
          rows={3}
          value={latex}
          maxLength={MAX_EQUATION_LATEX}
          spellCheck={false}
          aria-describedby={hintId}
          aria-invalid={error !== null}
          onChange={(event) => setLatex(event.target.value)}
        />
        <p id={hintId} className="hint">
          Write it as in LaTeX, without the $ signs: \frac{"{a}{b}"} for a fraction, x^2 for a
          power, \sqrt{"{x}"} for a root, \alpha for Greek letters.
        </p>
      </div>
      {editing ? null : (
        <div className="actions" role="group" aria-label="Examples">
          {EXAMPLES.map((example) => (
            <button key={example.name} type="button" onClick={() => setLatex(example.latex)}>
              {example.name}
            </button>
          ))}
        </div>
      )}
      <div className="field field-inline">
        <input
          id={colorId}
          type="color"
          value={color}
          onChange={(event) => setColor(event.target.value)}
        />
        <label htmlFor={colorId}>Colour</label>
      </div>
      <button
        type="button"
        className="button-primary"
        disabled={busy || latex.trim() === ""}
        onClick={() => void save()}
      >
        {busy ? "Making the equation…" : editing ? "Update equation" : "Add equation at playhead"}
      </button>
      {error === null ? null : (
        <p role="alert" className="inline-alert">
          {error}
        </p>
      )}
    </fieldset>
  );
}
