import { fontRegistrations } from "@opencut/fonts";
import { DEFAULT_TEXT_STYLE, drawTextOverlay } from "@opencut/text-render";

import { browserPreviewEnvironment } from "../preview/preview-environment.js";

/* Runs in the browser for the Text Overlay browser test (an inline script cannot import packages). */
export const textPage = {
  environment: browserPreviewEnvironment(),
  drawTextOverlay,
  DEFAULT_TEXT_STYLE,
  fontRegistrations,
};
