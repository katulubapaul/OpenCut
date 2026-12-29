import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";

import { fontFilePath } from "@opencut/fonts/node";

import { SERVICE_ERROR_CODES, ServiceError } from "../errors.js";
import { requireParam } from "../projects/project-routes.js";
import { defineRoute } from "../router.js";
import type { LocalServiceContext, LocalServiceRoute } from "../server.js";

/**
 * `GET /api/fonts/:file` serves the Bundled Fonts and their licences to the editor.
 * Public: the browser loads fonts without the session token, and they are not secret.
 * Only the files in the font catalogue can be named.
 */
export function fontRoutes(): LocalServiceRoute[] {
  return [
    defineRoute<LocalServiceContext>({
      method: "GET",
      path: "/api/fonts/:file",
      auth: "public",
      handler: async ({ params, request }) => {
        const file = requireParam(params, "file");
        const path = fontFilePath(file);
        const size =
          path === null
            ? null
            : await stat(path).then(
                (info) => info.size,
                () => null,
              );
        if (path === null || size === null) {
          throw new ServiceError(404, SERVICE_ERROR_CODES.notFound, "The font does not exist.");
        }
        return {
          status: 200,
          headers: {
            "Content-Type": file.endsWith(".txt") ? "text/plain; charset=utf-8" : "font/ttf",
            "Content-Length": String(size),
            "Cache-Control": "public, max-age=86400",
            "Cross-Origin-Resource-Policy": "same-origin",
          },
          ...(request.method === "HEAD" ? {} : { stream: createReadStream(path) }),
        };
      },
    }),
  ];
}
