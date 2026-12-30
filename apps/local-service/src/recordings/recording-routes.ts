import { defineRoute } from "../router.js";
import type { LocalServiceContext, LocalServiceRoute } from "../server.js";
import { requireParam } from "../projects/project-routes.js";
import type { RecordingService } from "./recording-service.js";

/**
 * `POST /api/projects/:projectId/recordings`: the body is the recorded sound itself
 * (audio/webm or audio/ogg). Answers with the import result, as an asset import does.
 * Each upload is a new recording, so no Idempotency-Key is used.
 */
export function recordingRoutes(service: RecordingService): LocalServiceRoute[] {
  return [
    defineRoute<LocalServiceContext>({
      method: "POST",
      path: "/api/projects/:projectId/recordings",
      rawBody: true,
      handler: async ({ request, params, signal }) => ({
        status: 201,
        body: await service.save(requireParam(params, "projectId"), {
          contentType: request.headers["content-type"],
          body: request,
          signal,
        }),
      }),
    }),
  ];
}
