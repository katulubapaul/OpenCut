import {
  CreateTranscriptionConsentRequestV1Schema,
  CreateTranscriptionRequestV1Schema,
  type CreateTranscriptionConsentRequestV1,
  type CreateTranscriptionRequestV1,
} from "@opencut/contracts";

import {
  assertKeysMatch,
  IDEMPOTENT_REPLAY_HEADER,
  readIdempotencyKey,
  requireParam,
} from "../projects/project-routes.js";
import { defineRoute } from "../router.js";
import type { LocalServiceContext, LocalServiceRoute } from "../server.js";
import type { TranscriptionService } from "./transcription-service.js";

/**
 * Transcription routes. Mutations require the session token and an Idempotency-Key
 * header equal to the body's `idempotencyKey`.
 *
 *   GET  /api/transcription/providers                      -> { providers }
 *   POST /api/projects/:projectId/transcription-consents   -> { consent, firstTransfer }
 *   POST /api/projects/:projectId/transcriptions           -> { transcription } (202)
 *   GET  /api/projects/:projectId/transcriptions           -> { transcriptions }
 *   GET  /api/projects/:projectId/transcriptions/:id       -> { transcription }
 */
export function transcriptionRoutes(service: TranscriptionService): LocalServiceRoute[] {
  const replayHeaders = (replayed: boolean) =>
    replayed ? { headers: { [IDEMPOTENT_REPLAY_HEADER]: "true" } } : {};
  return [
    defineRoute<LocalServiceContext>({
      method: "GET",
      path: "/api/transcription/providers",
      handler: () => ({ status: 200, body: { providers: service.listProviders() } }),
    }),
    defineRoute<LocalServiceContext, CreateTranscriptionConsentRequestV1>({
      method: "POST",
      path: "/api/projects/:projectId/transcription-consents",
      bodySchema: CreateTranscriptionConsentRequestV1Schema,
      handler: ({ request, params, body }) => {
        assertKeysMatch(readIdempotencyKey(request), body.idempotencyKey, "idempotencyKey");
        const result = service.createConsent(requireParam(params, "projectId"), body);
        return { status: result.status, body: result.body, ...replayHeaders(result.replayed) };
      },
    }),
    defineRoute<LocalServiceContext, CreateTranscriptionRequestV1>({
      method: "POST",
      path: "/api/projects/:projectId/transcriptions",
      bodySchema: CreateTranscriptionRequestV1Schema,
      handler: ({ request, params, body }) => {
        assertKeysMatch(readIdempotencyKey(request), body.idempotencyKey, "idempotencyKey");
        const result = service.create(requireParam(params, "projectId"), body);
        return { status: result.status, body: result.body, ...replayHeaders(result.replayed) };
      },
    }),
    defineRoute<LocalServiceContext>({
      method: "GET",
      path: "/api/projects/:projectId/transcriptions",
      handler: ({ params }) => ({
        status: 200,
        body: { transcriptions: service.list(requireParam(params, "projectId")) },
      }),
    }),
    defineRoute<LocalServiceContext>({
      method: "GET",
      path: "/api/projects/:projectId/transcriptions/:transcriptionId",
      handler: ({ params }) => ({
        status: 200,
        body: {
          transcription: service.get(
            requireParam(params, "projectId"),
            requireParam(params, "transcriptionId"),
          ),
        },
      }),
    }),
  ];
}
