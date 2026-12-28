import { ReframeClipRequestV1Schema, type ReframeClipRequestV1 } from "@opencut/contracts";

import {
  assertKeysMatch,
  IDEMPOTENT_REPLAY_HEADER,
  readIdempotencyKey,
  requireParam,
} from "../projects/project-routes.js";
import { defineRoute } from "../router.js";
import type { LocalServiceContext, LocalServiceRoute } from "../server.js";
import type { ReframeService } from "./reframe-service.js";

/**
 *   POST /api/projects/:projectId/reframes -> { snapshot }
 *
 * Follows the designated subject and applies the crop and flagged ranges as one edit.
 */
export function reframeRoutes(service: ReframeService): LocalServiceRoute[] {
  return [
    defineRoute<LocalServiceContext, ReframeClipRequestV1>({
      method: "POST",
      path: "/api/projects/:projectId/reframes",
      bodySchema: ReframeClipRequestV1Schema,
      handler: async ({ request, params, body }) => {
        assertKeysMatch(readIdempotencyKey(request), body.idempotencyKey, "idempotencyKey");
        const result = await service.reframe(requireParam(params, "projectId"), body);
        return {
          status: result.status,
          body: result.body,
          ...(result.replayed ? { headers: { [IDEMPOTENT_REPLAY_HEADER]: "true" } } : {}),
        };
      },
    }),
  ];
}
