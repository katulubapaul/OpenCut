import { useEditor, useEditorState } from "./editor-context.js";

/** Global alert for the latest failed user-initiated operation. */
export function ErrorBanner() {
  const { store } = useEditor();
  const error = useEditorState((state) => state.lastError);
  if (error === null) return null;
  return (
    <div role="alert" className="error-banner">
      <p>
        {error.message} <span className="error-code">(code: {error.code})</span>
      </p>
      <button type="button" onClick={() => store.dismissError()}>
        Dismiss error
      </button>
    </div>
  );
}
