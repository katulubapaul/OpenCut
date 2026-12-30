import { MeasureLoudnessRequestV1Schema, type MeasureLoudnessRequestV1 } from "@opencut/contracts";

import { defineRoute } from "../router.js";
import type { LocalServiceContext, LocalServiceRoute } from "../server.js";
import { requireParam } from "../projects/project-routes.js";
import type { LoudnessService } from "./loudness-service.js";

/** `POST /api/projects/:projectId/loudness`: measures part of a file. Changes nothing. */
export function loudnessRoutes(service: LoudnessService): LocalServiceRoute[] {
  return [
    defineRoute<LocalServiceContext, MeasureLoudnessRequestV1>({
      method: "POST",
      path: "/api/projects/:projectId/loudness",
      bodySchema: MeasureLoudnessRequestV1Schema,
      handler: async ({ params, body, signal }) => ({
        status: 200,
        body: await service.measure(requireParam(params, "projectId"), body, signal),
      }),
    }),
  ];
}
