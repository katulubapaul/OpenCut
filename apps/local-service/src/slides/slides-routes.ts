import { ImportSlidesRequestV1Schema, type ImportSlidesRequestV1 } from "@opencut/contracts";

import { defineRoute } from "../router.js";
import type { LocalServiceContext, LocalServiceRoute } from "../server.js";
import { requireParam } from "../projects/project-routes.js";
import type { SlidesService } from "./slides-service.js";

/**
 * `POST /api/projects/:projectId/slides`: draws each page of a PDF as a picture and
 * imports them in page order. Answers with the import result, as an asset import does.
 */
export function slidesRoutes(service: SlidesService): LocalServiceRoute[] {
  return [
    defineRoute<LocalServiceContext, ImportSlidesRequestV1>({
      method: "POST",
      path: "/api/projects/:projectId/slides",
      bodySchema: ImportSlidesRequestV1Schema,
      handler: async ({ params, body, signal }) => {
        const result = await service.importSlides(requireParam(params, "projectId"), body, signal);
        return { status: result.status, body: result.body };
      },
    }),
  ];
}
