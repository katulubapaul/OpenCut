import { CaptureFrameRequestV1Schema, type CaptureFrameRequestV1 } from "@opencut/contracts";

import { defineRoute } from "../router.js";
import type { LocalServiceContext, LocalServiceRoute } from "../server.js";
import { requireParam } from "../projects/project-routes.js";
import type { FrameService } from "./frame-service.js";

/**
 * `POST /api/projects/:projectId/frames`: saves one frame of a video as a picture and
 * imports it, for a freeze frame. Answers with the import result.
 */
export function frameRoutes(service: FrameService): LocalServiceRoute[] {
  return [
    defineRoute<LocalServiceContext, CaptureFrameRequestV1>({
      method: "POST",
      path: "/api/projects/:projectId/frames",
      bodySchema: CaptureFrameRequestV1Schema,
      handler: async ({ params, body, signal }) => {
        const result = await service.capture(requireParam(params, "projectId"), body, signal);
        return { status: result.status, body: result.body };
      },
    }),
  ];
}
