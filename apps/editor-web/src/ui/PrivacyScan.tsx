import type { PrivacyKind } from "@opencut/contracts";
import { useState } from "react";

import type { ClipRef } from "../store/editor-store.js";
import type { PlacedFinding } from "../timeline/privacy-blurs.js";
import { useEditor } from "./editor-context.js";
import { formatTimecode } from "./timecode.js";

/*
 * "Find private information", in the Blur tab for a selected video clip: the clip's
 * text is read on this computer, and what looks private (emails, API keys and tokens,
 * passwords, card and phone numbers) is listed with when and where it shows. The ticked
 * ones are blurred in one go; each blur can then be adjusted or deleted as usual.
 */

export const PRIVACY_KIND_NAMES: Readonly<Record<PrivacyKind, string>> = {
  email: "Email address",
  api_key: "Key or token",
  password: "Password",
  card_number: "Card number",
  phone: "Phone number",
};

type Scan =
  | { readonly status: "idle" }
  | { readonly status: "scanning" }
  | { readonly status: "done"; readonly placed: PlacedFinding[]; readonly framesRead: number }
  | { readonly status: "error"; readonly message: string };

export function PrivacyScan({ clipRef }: { clipRef: ClipRef }) {
  const { store } = useEditor();
  const [scan, setScan] = useState<Scan>({ status: "idle" });
  const [chosen, setChosen] = useState<ReadonlySet<number>>(new Set());
  const [announcement, setAnnouncement] = useState("");

  async function start(): Promise<void> {
    setScan({ status: "scanning" });
    setAnnouncement("");
    const result = await store.scanClipPrivacy(clipRef);
    if (!result.ok) {
      setScan({
        status: "error",
        message: `The clip was not scanned. ${result.error?.message ?? "Try again."}`,
      });
      return;
    }
    setScan({ status: "done", placed: result.placed, framesRead: result.framesRead });
    setChosen(new Set(result.placed.map((_, index) => index)));
  }

  async function blur(): Promise<void> {
    if (scan.status !== "done") return;
    const current = store.getState().project.snapshot;
    if (current === null) return;
    const { buildPrivacyBlurs } = await import("../timeline/privacy-blurs.js");
    const picked = scan.placed.filter((_, index) => chosen.has(index));
    const built = buildPrivacyBlurs(current, picked, () => store.newId());
    for (const command of built.commands) {
      if (!(await store.dispatchCommand(command))) return;
    }
    // The video stays selected, so this message stays in view.
    setAnnouncement(
      `Added ${String(built.clips.length)} blur${built.clips.length === 1 ? "" : "s"} on the graphics tracks. Check them in the Preview; select one on the Timeline to move, trim or delete it.`,
    );
    setScan({ status: "idle" });
  }

  return (
    <fieldset className="text-style-group privacy-scan" aria-busy={scan.status === "scanning"}>
      <legend>Find private information</legend>
      <p className="hint">
        Reads the text in this clip on your computer and finds email addresses, keys and tokens,
        passwords, and card and phone numbers, so you can blur them. It takes about a second for
        each second where the screen changes. Nothing is sent anywhere.
      </p>
      <button type="button" disabled={scan.status === "scanning"} onClick={() => void start()}>
        {scan.status === "scanning" ? "Reading the screen…" : "Scan this clip"}
      </button>
      {scan.status === "error" ? (
        <p role="alert" className="inline-alert">
          {scan.message}
        </p>
      ) : null}
      {scan.status === "done" ? (
        scan.placed.length === 0 ? (
          <p data-testid="privacy-summary">
            Nothing private found in {scan.framesRead} frame{scan.framesRead === 1 ? "" : "s"}.
            Automatic finding can miss things: watch the lesson through before you publish it.
          </p>
        ) : (
          <>
            <p data-testid="privacy-summary">
              Found {scan.placed.length} thing{scan.placed.length === 1 ? "" : "s"} to hide.
            </p>
            <ul aria-label="Private information found" className="privacy-list">
              {scan.placed.map((item, index) => (
                <li key={`${String(item.range.startUs)}-${String(index)}`}>
                  <label className="field-inline">
                    <input
                      type="checkbox"
                      checked={chosen.has(index)}
                      onChange={() =>
                        setChosen((now) => {
                          const next = new Set(now);
                          if (next.has(index)) next.delete(index);
                          else next.add(index);
                          return next;
                        })
                      }
                    />
                    <span>
                      {PRIVACY_KIND_NAMES[item.finding.kind]} <code>{item.finding.preview}</code>,{" "}
                      {formatTimecode(item.range.startUs)} to {formatTimecode(item.range.endUs)}
                    </span>
                  </label>{" "}
                  <button
                    type="button"
                    className="link-button"
                    onClick={() => store.setPlayhead(item.range.startUs)}
                  >
                    Show
                    <span className="visually-hidden">
                      {" "}
                      {PRIVACY_KIND_NAMES[item.finding.kind]} at{" "}
                      {formatTimecode(item.range.startUs)}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
            <button
              type="button"
              className="button-primary"
              disabled={chosen.size === 0}
              onClick={() => void blur()}
            >
              Blur {chosen.size} selected
            </button>
            <p className="hint">
              Automatic finding can miss things: watch the lesson through before you publish it.
            </p>
          </>
        )
      ) : null}
      <p role="status" aria-live="polite" data-testid="privacy-announcement">
        {announcement}
      </p>
    </fieldset>
  );
}
