/*
 * The App loads the editor as a separate script (React.lazy). In component tests it is
 * imported up front, so opening a project does not wait on transforming the editor's
 * modules, which can take longer than a query's timeout when many test files run at once.
 */
if (typeof document !== "undefined") {
  await import("../ui/EditorShell.js");
}

export {};
