import { CreateRenderRequestV1Schema, type CreateRenderRequestV1 } from "@opencut/contracts";

import {
  assertKeysMatch,
  IDEMPOTENT_REPLAY_HEADER,
  readIdempotencyKey,
  requireParam,
} from "../projects/project-routes.js";
import { defineRoute } from "../router.js";
import type { LocalServiceContext, LocalServiceRoute } from "../server.js";
import type { RenderJobService } from "./render-job-service.js";

/**
 *   POST   /api/projects/:projectId/renders             -> { render } (201)
 *   GET    /api/projects/:projectId/renders             -> { renders }
 *   GET    /api/projects/:projectId/renders/:renderId   -> { render }
 *   DELETE /api/projects/:projectId/renders/:renderId   -> { render }   (cancels)
 */
export function renderRoutes(service: RenderJobService): LocalServiceRoute[] {
  return [
    defineRoute<LocalServiceContext, CreateRenderRequestV1>({
      method: "POST",
      path: "/api/projects/:projectId/renders",
      bodySchema: CreateRenderRequestV1Schema,
      handler: ({ request, params, body }) => {
        assertKeysMatch(readIdempotencyKey(request), body.idempotencyKey, "idempotencyKey");
        const result = service.create(requireParam(params, "projectId"), body);
        return {
          status: result.status,
          body: result.body,
          ...(result.replayed ? { headers: { [IDEMPOTENT_REPLAY_HEADER]: "true" } } : {}),
        };
      },
    }),
    defineRoute<LocalServiceContext>({
      method: "GET",
      path: "/api/projects/:projectId/renders",
      handler: ({ params }) => ({
        status: 200,
        body: { renders: service.list(requireParam(params, "projectId")) },
      }),
    }),
    defineRoute<LocalServiceContext>({
      method: "GET",
      path: "/api/projects/:projectId/renders/:renderId",
      handler: ({ params }) => ({
        status: 200,
        body: {
          render: service.get(requireParam(params, "projectId"), requireParam(params, "renderId")),
        },
      }),
    }),
    defineRoute<LocalServiceContext>({
      method: "DELETE",
      path: "/api/projects/:projectId/renders/:renderId",
      handler: ({ params }) => ({
        status: 200,
        body: {
          render: service.cancel(
            requireParam(params, "projectId"),
            requireParam(params, "renderId"),
          ),
        },
      }),
    }),
  ];
}
