import { CleanAudioRequestV1Schema, type CleanAudioRequestV1 } from "@opencut/contracts";

import { defineRoute } from "../router.js";
import type { LocalServiceContext, LocalServiceRoute } from "../server.js";
import { requireParam } from "../projects/project-routes.js";
import type { AudioCleanupService } from "./audio-cleanup-service.js";

/**
 * `POST /api/projects/:projectId/audio-cleanup`: makes a copy of a file with cleaner
 * sound and imports it. Answers with the import result, as an asset import does.
 */
export function audioCleanupRoutes(service: AudioCleanupService): LocalServiceRoute[] {
  return [
    defineRoute<LocalServiceContext, CleanAudioRequestV1>({
      method: "POST",
      path: "/api/projects/:projectId/audio-cleanup",
      bodySchema: CleanAudioRequestV1Schema,
      handler: async ({ params, body, signal }) => {
        const result = await service.clean(requireParam(params, "projectId"), body, signal);
        return { status: result.status, body: result.body };
      },
    }),
  ];
}
