import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import { createEditorApp } from "./bootstrap.js";
import { isApplePlatform } from "./commands/shortcuts.js";
import { readLaunchConfig } from "./launch-config.js";
import { App, MissingSessionNotice } from "./ui/App.js";
import { applyTheme, initialTheme } from "./ui/theme.js";

// Before the first render, so the page does not flash the other theme.
applyTheme(initialTheme());

const container = document.getElementById("root");
if (container === null) throw new Error("OpenCut root element is missing");

const config = readLaunchConfig({
  location: window.location,
  storage: window.sessionStorage,
  replaceUrl: (url) => window.history.replaceState(window.history.state, "", url),
});

const root = createRoot(container);
if (config === null) {
  root.render(<MissingSessionNotice />);
} else {
  const app = createEditorApp(config);
  root.render(
    <StrictMode>
      <App
        store={app.store}
        registry={app.registry}
        isApple={isApplePlatform(window.navigator)}
        keyboardTarget={window}
      />
    </StrictMode>,
  );
  window.addEventListener("pagehide", () => app.store.dispose());
}
