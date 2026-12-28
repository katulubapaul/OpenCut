import { useEffect, useId } from "react";

import type { RecoveryOffer } from "../api/responses.js";
import { useEditor, useEditorState } from "./editor-context.js";

function acceptLabel(offer: RecoveryOffer): string {
  return offer.kind === "restore" ? "Restore project" : "Keep recovered edits";
}

/**
 * Offers crash recovery for projects the local service found after an unexpected exit.
 * Nothing is restored until the Creator chooses; outcomes are announced politely.
 */
export function RecoveryPrompt() {
  const { store } = useEditor();
  const recovery = useEditorState((state) => state.recovery);
  const baseId = useId();
  const headingId = `${baseId}-heading`;

  useEffect(() => {
    if (store.getState().recovery.status === "idle") void store.loadRecovery();
  }, [store]);

  const deciding = recovery.decidingProjectId !== null;

  return (
    <>
      <p role="status" aria-live="polite" data-testid="recovery-status" className="recovery-status">
        {recovery.announcement ?? ""}
      </p>

      {recovery.error !== null ? (
        <div role="alert">
          <p>Recovery could not be completed. {recovery.error.message}</p>
          <button type="button" onClick={() => void store.loadRecovery()}>
            Check for recovered work again
          </button>
        </div>
      ) : null}

      {recovery.offers.length > 0 ? (
        <section aria-labelledby={headingId} className="recovery-prompt">
          <h3 id={headingId}>Recover work after an unexpected exit</h3>
          <ul aria-labelledby={headingId}>
            {recovery.offers.map((offer, index) => {
              const messageId = `${baseId}-message-${String(index)}`;
              const busy = recovery.decidingProjectId === offer.projectId;
              return (
                <li key={offer.projectId}>
                  <h4>{offer.projectName}</h4>
                  <p id={messageId}>{offer.message}</p>
                  {offer.canAccept ? (
                    <button
                      type="button"
                      disabled={deciding}
                      aria-busy={busy}
                      aria-label={`${acceptLabel(offer)}: ${offer.projectName}`}
                      aria-describedby={messageId}
                      onClick={() => void store.decideRecovery(offer.projectId, "accept")}
                    >
                      {acceptLabel(offer)}
                    </button>
                  ) : null}{" "}
                  <button
                    type="button"
                    disabled={deciding}
                    aria-label={`Dismiss recovery: ${offer.projectName}`}
                    onClick={() => void store.decideRecovery(offer.projectId, "dismiss")}
                  >
                    Dismiss
                  </button>
                </li>
              );
            })}
          </ul>
        </section>
      ) : null}
    </>
  );
}
