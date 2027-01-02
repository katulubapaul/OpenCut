import { BRAND_LOGO_CORNERS, type BrandKitV1 } from "@opencut/contracts";
import { BUNDLED_FONTS } from "@opencut/fonts";
import { useEffect, useId, useState, type ReactNode } from "react";

import type { BrandParts } from "../brand/brand-apply.js";
import { useEditor } from "./editor-context.js";
import { FilePicker } from "./FilePicker.js";
import { parseImportPaths } from "./MediaBin.js";

/*
 * The Brand tab: a brand kit (a logo, text and accent colours, fonts, an intro and an
 * outro) kept for this computer, and applied to the open project in one go. The kit's
 * files are paths in the import folders; they are imported when the kit is applied.
 */

export const NEW_BRAND_KIT: BrandKitV1 = {
  name: "My brand",
  colors: { text: "#ffffff", accent: "#3d5afe" },
  headingFontId: "montserrat",
  bodyFontId: "inter",
  logo: null,
  introUri: null,
  outroUri: null,
};

const CORNER_NAMES: Readonly<Record<(typeof BRAND_LOGO_CORNERS)[number], string>> = {
  top_left: "Top left",
  top_right: "Top right",
  bottom_left: "Bottom left",
  bottom_right: "Bottom right",
};

const fileName = (uri: string) =>
  uri
    .split(/[\\/]/)
    .filter((part) => part.length > 0)
    .at(-1) ?? uri;

/** A file of the kit: its name, and buttons to choose another or remove it. */
function FileField({
  label,
  value,
  onChange,
  hint,
}: {
  label: string;
  value: string | null;
  onChange: (uri: string | null) => void;
  hint: string;
}) {
  const [picking, setPicking] = useState(false);
  const [typed, setTyped] = useState("");
  const id = useId();
  return (
    <div className="field brand-file">
      <label htmlFor={id}>{label}</label>
      <p className="brand-file-name" data-testid={`${label}-file`}>
        {value === null ? "None" : fileName(value)}
      </p>
      <input
        id={id}
        value={typed}
        placeholder="Paste a file path"
        spellCheck={false}
        onChange={(event) => setTyped(event.target.value)}
        onKeyDown={(event) => {
          if (event.key !== "Enter") return;
          const path = parseImportPaths(typed)[0];
          if (path !== undefined) onChange(path);
          setTyped("");
        }}
        onBlur={() => {
          const path = parseImportPaths(typed)[0];
          if (path !== undefined) onChange(path);
          setTyped("");
        }}
      />
      <div className="actions">
        <button type="button" onClick={() => setPicking(true)}>
          Browse…
        </button>
        {value === null ? null : (
          <button type="button" onClick={() => onChange(null)}>
            Remove<span className="visually-hidden"> {label.toLowerCase()}</span>
          </button>
        )}
      </div>
      <p className="hint">{hint}</p>
      {picking ? (
        <FilePicker
          onClose={() => setPicking(false)}
          onImport={(paths) => {
            setPicking(false);
            if (paths[0] !== undefined) onChange(paths[0]);
          }}
        />
      ) : null}
    </div>
  );
}

function Field({ label, children }: { label: string; children: (id: string) => ReactNode }) {
  const id = useId();
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      {children(id)}
    </div>
  );
}

export function BrandPanel() {
  const { store } = useEditor();
  const [kit, setKit] = useState<BrandKitV1 | null>(null);
  const [saved, setSaved] = useState<BrandKitV1 | null>(null);
  const [status, setStatus] = useState<"loading" | "ready" | "error">("loading");
  const [message, setMessage] = useState("");
  const [parts, setParts] = useState<BrandParts>({
    logo: true,
    text: true,
    intro: true,
    outro: true,
  });
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let live = true;
    void store.loadBrandKit().then((result) => {
      if (!live) return;
      if (!result.ok) {
        setStatus("error");
        setMessage(result.message);
        return;
      }
      setKit(result.brandKit);
      setSaved(result.brandKit);
      setStatus("ready");
    });
    return () => {
      live = false;
    };
  }, [store]);

  if (status === "loading") {
    return (
      <section aria-labelledby="brand-heading" className="brand-panel">
        <h3 id="brand-heading">Brand</h3>
        <p className="hint">Loading the brand kit…</p>
      </section>
    );
  }

  const update = (change: Partial<BrandKitV1>) =>
    setKit((now) => ({ ...(now ?? NEW_BRAND_KIT), ...change }));
  const changed = JSON.stringify(kit) !== JSON.stringify(saved);

  async function save(next: BrandKitV1 | null): Promise<boolean> {
    const result = await store.saveBrandKit(next);
    if (!result.ok) {
      setMessage(`The brand kit was not saved. ${result.message}`);
      return false;
    }
    setSaved(next);
    setKit(next);
    setMessage(
      next === null ? "The brand kit is removed." : "The brand kit is saved for every project.",
    );
    return true;
  }

  async function apply(): Promise<void> {
    if (kit === null) return;
    setBusy(true);
    if (changed && !(await save(kit))) {
      setBusy(false);
      return;
    }
    setMessage("Applying the brand kit…");
    const result = await store.applyBrandKit(kit, parts);
    setBusy(false);
    const done =
      result.done.length === 0
        ? "Nothing was changed."
        : `Added or changed: ${result.done.join(", ")}.`;
    setMessage(
      `${done}${result.problems.length === 0 ? "" : ` ${result.problems.join(" ")}`}${result.done.length > 0 ? " Undo takes back each step." : ""}`,
    );
  }

  return (
    <section aria-labelledby="brand-heading" className="brand-panel">
      <h3 id="brand-heading">Brand</h3>
      {status === "error" ? (
        <p role="alert" className="inline-alert">
          The brand kit could not be loaded. {message}
        </p>
      ) : null}
      {kit === null ? (
        <>
          <p className="hint">
            A brand kit gives every lesson the same look: your logo in a corner, your colours and
            fonts on titles, and the same intro and outro. It is kept on this computer for all your
            projects.
          </p>
          <button
            type="button"
            className="button-primary"
            onClick={() => setKit({ ...NEW_BRAND_KIT })}
          >
            Make a brand kit
          </button>
        </>
      ) : (
        <>
          <fieldset className="text-style-group">
            <legend>Brand kit</legend>
            <Field label="Name">
              {(id) => (
                <input
                  id={id}
                  value={kit.name}
                  maxLength={80}
                  onChange={(event) => update({ name: event.target.value })}
                />
              )}
            </Field>
            <div className="field-row">
              <Field label="Text colour">
                {(id) => (
                  <input
                    id={id}
                    type="color"
                    value={kit.colors.text}
                    onChange={(event) =>
                      update({ colors: { ...kit.colors, text: event.target.value } })
                    }
                  />
                )}
              </Field>
              <Field label="Accent colour">
                {(id) => (
                  <input
                    id={id}
                    type="color"
                    value={kit.colors.accent}
                    onChange={(event) =>
                      update({ colors: { ...kit.colors, accent: event.target.value } })
                    }
                  />
                )}
              </Field>
            </div>
            <div className="field-row">
              {(["headingFontId", "bodyFontId"] as const).map((key) => (
                <Field key={key} label={key === "headingFontId" ? "Title font" : "Text font"}>
                  {(id) => (
                    <select
                      id={id}
                      value={kit[key]}
                      onChange={(event) => update({ [key]: event.target.value })}
                    >
                      {BUNDLED_FONTS.map((font) => (
                        <option key={font.id} value={font.id}>
                          {font.name}
                        </option>
                      ))}
                    </select>
                  )}
                </Field>
              ))}
            </div>
            <FileField
              label="Logo"
              value={kit.logo?.sourceUri ?? null}
              hint="A PNG with a see-through background looks best."
              onChange={(uri) =>
                update({
                  logo:
                    uri === null
                      ? null
                      : {
                          corner: "top_right",
                          sizePercent: 12,
                          opacity: 0.9,
                          ...kit.logo,
                          sourceUri: uri,
                        },
                })
              }
            />
            {kit.logo === null ? null : (
              <div className="field-row">
                <Field label="Logo corner">
                  {(id) => (
                    <select
                      id={id}
                      value={kit.logo?.corner}
                      onChange={(event) =>
                        kit.logo !== null &&
                        update({
                          logo: {
                            ...kit.logo,
                            corner: event.target.value as (typeof BRAND_LOGO_CORNERS)[number],
                          },
                        })
                      }
                    >
                      {BRAND_LOGO_CORNERS.map((corner) => (
                        <option key={corner} value={corner}>
                          {CORNER_NAMES[corner]}
                        </option>
                      ))}
                    </select>
                  )}
                </Field>
                <Field label="Logo size (% of width)">
                  {(id) => (
                    <input
                      id={id}
                      type="number"
                      min={3}
                      max={40}
                      value={kit.logo?.sizePercent}
                      onChange={(event) => {
                        const value = Number(event.target.value);
                        if (kit.logo !== null && value >= 3 && value <= 40) {
                          update({ logo: { ...kit.logo, sizePercent: value } });
                        }
                      }}
                    />
                  )}
                </Field>
              </div>
            )}
            <FileField
              label="Intro"
              value={kit.introUri}
              hint="A short video or picture played before every lesson."
              onChange={(introUri) => update({ introUri })}
            />
            <FileField
              label="Outro"
              value={kit.outroUri}
              hint="Played after the lesson: a subscribe card, the next lesson, your website."
              onChange={(outroUri) => update({ outroUri })}
            />
            <div className="actions">
              <button
                type="button"
                disabled={!changed || kit.name.trim() === ""}
                onClick={() => void save({ ...kit, name: kit.name.trim() })}
              >
                Save brand kit
              </button>
              <button type="button" onClick={() => void save(null)}>
                Remove brand kit
              </button>
            </div>
          </fieldset>

          <fieldset className="text-style-group">
            <legend>Apply to this project</legend>
            {(
              [
                ["logo", "Logo on the lesson", kit.logo !== null],
                ["text", "Brand fonts and colours on text", true],
                ["intro", "Intro at the start", kit.introUri !== null],
                ["outro", "Outro at the end", kit.outroUri !== null],
              ] as const
            ).map(([key, label, available]) => (
              <div key={key} className="field field-inline">
                <input
                  id={`brand-part-${key}`}
                  type="checkbox"
                  checked={available && parts[key]}
                  disabled={!available}
                  onChange={(event) => setParts((now) => ({ ...now, [key]: event.target.checked }))}
                />
                <label htmlFor={`brand-part-${key}`}>{label}</label>
              </div>
            ))}
            <button
              type="button"
              className="button-primary"
              disabled={busy || kit.name.trim() === ""}
              onClick={() => void apply()}
            >
              Apply brand kit
            </button>
          </fieldset>
        </>
      )}
      <p role="status" aria-live="polite" data-testid="brand-status">
        {status === "error" ? "" : message}
      </p>
    </section>
  );
}
