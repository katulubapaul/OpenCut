import { CreateRenderRequestV1Schema, type CreateRenderRequestV1 } from "@opencut/contracts";

import {
  assertKeysMatch,
  IDEMPOTENT_REPLAY_HEADER,
  readIdempotencyKey,
  requireParam,
} from "../projects/project-routes.js";
import { defineRoute } from "../router.js";
import type { LocalServiceContext, LocalServiceRoute } from "../server.js";
import type { MediaAccess } from "../media/media-access.js";
import type { RenderJobService } from "./render-job-service.js";

/**
 *   POST   /api/projects/:projectId/renders             -> { render } (201)
 *   GET    /api/projects/:projectId/renders             -> { renders }
 *   GET    /api/projects/:projectId/renders/:renderId   -> { render }
 *   DELETE /api/projects/:projectId/renders/:renderId   -> { render }   (cancels)
 *   GET    /api/projects/:projectId/export-options      -> { presets, destinationFolder }
 *   GET    /api/projects/:projectId/renders/:renderId/file-url[?download=1] -> { url, … }
 */
export function renderRoutes(service: RenderJobService, media: MediaAccess): LocalServiceRoute[] {
  return [
    defineRoute<LocalServiceContext>({
      method: "GET",
      path: "/api/projects/:projectId/export-options",
      handler: ({ params }) => ({
        status: 200,
        body: service.exportOptions(requireParam(params, "projectId")),
      }),
    }),
    defineRoute<LocalServiceContext>({
      method: "GET",
      path: "/api/projects/:projectId/renders/:renderId/file-url",
      handler: ({ params, url }) => {
        const projectId = requireParam(params, "projectId");
        const renderId = requireParam(params, "renderId");
        service.outputPath(projectId, renderId);
        return {
          status: 200,
          body: media.issueRenderLink(
            projectId,
            renderId,
            url.searchParams.get("download") === "1",
          ),
        };
      },
    }),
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
