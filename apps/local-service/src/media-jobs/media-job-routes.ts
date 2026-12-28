import {
  IdSchema,
  MediaJobActionRequestV1Schema,
  type MediaJobActionRequestV1,
} from "@opencut/contracts";

import { SERVICE_ERROR_CODES, ServiceError } from "../errors.js";
import {
  assertKeysMatch,
  IDEMPOTENT_REPLAY_HEADER,
  readIdempotencyKey,
  requireParam,
} from "../projects/project-routes.js";
import { defineRoute, type RouteResponse } from "../router.js";
import type { LocalServiceContext, LocalServiceRoute } from "../server.js";
import type { MediaJobMutationResult, MediaJobService } from "./media-job-service.js";

function mutationResponse(result: MediaJobMutationResult): RouteResponse {
  return {
    status: result.status,
    body: result.body,
    ...(result.replayed ? { headers: { [IDEMPOTENT_REPLAY_HEADER]: "true" } } : {}),
  };
}

function assetFilter(url: URL): string | undefined {
  const values = url.searchParams.getAll("assetId");
  if (values.length === 0) return undefined;
  const parsed = IdSchema.safeParse(values[0]);
  if (values.length > 1 || !parsed.success) {
    throw new ServiceError(
      400,
      SERVICE_ERROR_CODES.invalidRequest,
      "The assetId query parameter must appear once and be a valid identifier.",
    );
  }
  return parsed.data;
}

/**
 * Media job routes. Listing is read-only; cancel and retry require the session token and
 * an Idempotency-Key header equal to the body's `idempotencyKey`, like other mutations.
 *
 *   GET  /api/projects/:projectId/media-jobs[?assetId=...]   -> { jobs }
 *   POST /api/projects/:projectId/media-jobs/:jobId/cancel   -> { job } (200, or 202 while stopping)
 *   POST /api/projects/:projectId/media-jobs/:jobId/retry    -> { job }
 */
export function mediaJobRoutes(service: MediaJobService): LocalServiceRoute[] {
  const action = (name: "cancel" | "retry"): LocalServiceRoute =>
    defineRoute<LocalServiceContext, MediaJobActionRequestV1>({
      method: "POST",
      path: `/api/projects/:projectId/media-jobs/:jobId/${name}`,
      bodySchema: MediaJobActionRequestV1Schema,
      handler: ({ request, params, body }) => {
        const key = readIdempotencyKey(request);
        assertKeysMatch(key, body.idempotencyKey, "idempotencyKey");
        const projectId = requireParam(params, "projectId");
        const jobId = requireParam(params, "jobId");
        return mutationResponse(
          name === "cancel"
            ? service.cancel(projectId, jobId, body)
            : service.retry(projectId, jobId, body),
        );
      },
    });

  return [
    defineRoute<LocalServiceContext>({
      method: "GET",
      path: "/api/projects/:projectId/media-jobs",
      handler: ({ params, url }) => ({
        status: 200,
        body: { jobs: service.list(requireParam(params, "projectId"), assetFilter(url)) },
      }),
    }),
    action("cancel"),
    action("retry"),
  ];
}
