import { PrivacyScanRequestV1Schema, type PrivacyScanRequestV1 } from "@opencut/contracts";

import { defineRoute } from "../router.js";
import type { LocalServiceContext, LocalServiceRoute } from "../server.js";
import { requireParam } from "../projects/project-routes.js";
import type { PrivacyScanService } from "./privacy-scan-service.js";

/**
 * `POST /api/projects/:projectId/privacy-scan`: reads the text in part of a video and
 * answers with what looks private (emails, keys, passwords, card and phone numbers).
 * Nothing in the project changes.
 */
export function privacyRoutes(service: PrivacyScanService): LocalServiceRoute[] {
  return [
    defineRoute<LocalServiceContext, PrivacyScanRequestV1>({
      method: "POST",
      path: "/api/projects/:projectId/privacy-scan",
      bodySchema: PrivacyScanRequestV1Schema,
      handler: async ({ params, body, signal }) => ({
        status: 200,
        body: await service.scan(requireParam(params, "projectId"), body, signal),
      }),
    }),
  ];
}
