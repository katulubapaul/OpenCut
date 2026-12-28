import {
  RecoveryDecisionRequestV1Schema,
  type RecoveryDecisionRequestV1,
} from "@opencut/contracts";

import { SERVICE_ERROR_CODES, ServiceError } from "../errors.js";
import { IDEMPOTENT_REPLAY_HEADER, readIdempotencyKey } from "../projects/project-routes.js";
import { defineRoute } from "../router.js";
import type { LocalServiceContext, LocalServiceRoute } from "../server.js";
import type { RecoveryService } from "./recovery-service.js";

const PROJECT_ID_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9_-]{0,127})$/;

/**
 * GET  /api/recovery                          Crash-recovery offers of this launch.
 * POST /api/recovery/:projectId/decision      Accept or dismiss one project's offer.
 */
export function recoveryRoutes(service: RecoveryService): LocalServiceRoute[] {
  return [
    defineRoute<LocalServiceContext>({
      method: "GET",
      path: "/api/recovery",
      handler: async () => {
        await service.start();
        return { status: 200, body: service.getState() };
      },
    }),

    defineRoute<LocalServiceContext, RecoveryDecisionRequestV1>({
      method: "POST",
      path: "/api/recovery/:projectId/decision",
      bodySchema: RecoveryDecisionRequestV1Schema,
      handler: async ({ request, params, body }) => {
        const key = readIdempotencyKey(request);
        if (key !== body.idempotencyKey) {
          throw new ServiceError(
            400,
            SERVICE_ERROR_CODES.idempotencyKeyMismatch,
            "The Idempotency-Key header must equal idempotencyKey.",
          );
        }
        const projectId = params.projectId;
        if (projectId === undefined || !PROJECT_ID_PATTERN.test(projectId)) {
          throw new ServiceError(
            400,
            SERVICE_ERROR_CODES.invalidProjectId,
            "The project ID is not valid.",
          );
        }
        const result = await service.decide(projectId, body);
        return {
          status: result.status,
          body: result.body,
          ...(result.replayed ? { headers: { [IDEMPOTENT_REPLAY_HEADER]: "true" } } : {}),
        };
      },
    }),
  ];
}
