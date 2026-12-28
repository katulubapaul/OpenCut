import {
  CreateAiDisclosureRequestV1Schema,
  CreateEditPlanRequestV1Schema,
  EditPlanDecisionRequestV1Schema,
  type CreateAiDisclosureRequestV1,
  type CreateEditPlanRequestV1,
  type EditPlanDecisionRequestV1,
} from "@opencut/contracts";

import {
  assertKeysMatch,
  IDEMPOTENT_REPLAY_HEADER,
  readIdempotencyKey,
  requireParam,
} from "../projects/project-routes.js";
import { defineRoute } from "../router.js";
import type { LocalServiceContext, LocalServiceRoute } from "../server.js";
import type { AiPlanService } from "./ai-plan-service.js";

/**
 * AI planning routes. Mutations require the session token and an Idempotency-Key header
 * equal to the body's `idempotencyKey`.
 *
 *   GET  /api/ai/providers                          -> { providers }
 *   POST /api/projects/:projectId/ai/disclosures    -> { disclosure, firstTransfer }
 *   POST /api/projects/:projectId/ai/plans          -> { plan } (202, status "draft")
 *   GET  /api/projects/:projectId/ai/plans          -> { plans }
 *   GET  /api/projects/:projectId/ai/plans/:planId  -> { plan }
 *   POST /api/projects/:projectId/ai/plans/:planId/decisions -> { plan, results, revision }
 */
export function aiRoutes(service: AiPlanService): LocalServiceRoute[] {
  const replayHeaders = (replayed: boolean) =>
    replayed ? { headers: { [IDEMPOTENT_REPLAY_HEADER]: "true" } } : {};
  return [
    defineRoute<LocalServiceContext>({
      method: "GET",
      path: "/api/ai/providers",
      handler: () => ({ status: 200, body: { providers: service.listProviders() } }),
    }),
    defineRoute<LocalServiceContext, CreateAiDisclosureRequestV1>({
      method: "POST",
      path: "/api/projects/:projectId/ai/disclosures",
      bodySchema: CreateAiDisclosureRequestV1Schema,
      handler: ({ request, params, body }) => {
        assertKeysMatch(readIdempotencyKey(request), body.idempotencyKey, "idempotencyKey");
        const result = service.createDisclosure(requireParam(params, "projectId"), body);
        return { status: result.status, body: result.body, ...replayHeaders(result.replayed) };
      },
    }),
    defineRoute<LocalServiceContext, CreateEditPlanRequestV1>({
      method: "POST",
      path: "/api/projects/:projectId/ai/plans",
      bodySchema: CreateEditPlanRequestV1Schema,
      handler: ({ request, params, body }) => {
        assertKeysMatch(readIdempotencyKey(request), body.idempotencyKey, "idempotencyKey");
        const result = service.createPlan(requireParam(params, "projectId"), body);
        return { status: result.status, body: result.body, ...replayHeaders(result.replayed) };
      },
    }),
    defineRoute<LocalServiceContext>({
      method: "GET",
      path: "/api/projects/:projectId/ai/plans",
      handler: ({ params }) => ({
        status: 200,
        body: { plans: service.list(requireParam(params, "projectId")) },
      }),
    }),
    defineRoute<LocalServiceContext, EditPlanDecisionRequestV1>({
      method: "POST",
      path: "/api/projects/:projectId/ai/plans/:planId/decisions",
      bodySchema: EditPlanDecisionRequestV1Schema,
      handler: ({ request, params, body }) => {
        assertKeysMatch(readIdempotencyKey(request), body.idempotencyKey, "idempotencyKey");
        return {
          status: 200,
          body: service.decide(
            requireParam(params, "projectId"),
            requireParam(params, "planId"),
            body,
          ),
        };
      },
    }),
    defineRoute<LocalServiceContext>({
      method: "GET",
      path: "/api/projects/:projectId/ai/plans/:planId",
      handler: ({ params }) => ({
        status: 200,
        body: {
          plan: service.get(requireParam(params, "projectId"), requireParam(params, "planId")),
        },
      }),
    }),
  ];
}
