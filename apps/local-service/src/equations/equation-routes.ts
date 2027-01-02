import { RenderEquationRequestV1Schema, type RenderEquationRequestV1 } from "@opencut/contracts";

import { defineRoute } from "../router.js";
import type { LocalServiceContext, LocalServiceRoute } from "../server.js";
import { requireParam } from "../projects/project-routes.js";
import type { EquationService } from "./equation-service.js";

/**
 * `POST /api/projects/:projectId/equations`: makes a picture of a LaTeX equation in the
 * Project and imports it. Answers like an import; a LaTeX mistake answers 422 with
 * MathJax's message.
 */
export function equationRoutes(service: EquationService): LocalServiceRoute[] {
  return [
    defineRoute<LocalServiceContext, RenderEquationRequestV1>({
      method: "POST",
      path: "/api/projects/:projectId/equations",
      bodySchema: RenderEquationRequestV1Schema,
      handler: async ({ params, body, signal }) => {
        const result = await service.render(requireParam(params, "projectId"), body, signal);
        return { status: result.status, body: result.body };
      },
    }),
  ];
}
