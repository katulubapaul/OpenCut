import { defineRoute } from "../router.js";
import type { LocalServiceContext, LocalServiceRoute } from "../server.js";
import { requireParam } from "../projects/project-routes.js";
import { SERVICE_ERROR_CODES, ServiceError } from "../errors.js";
import { RECORDING_KINDS, type RecordingKind, type RecordingService } from "./recording-service.js";

/**
 * `POST /api/projects/:projectId/recordings[?kind=voice|screen|camera]`: the body is the
 * recording itself: audio/webm or audio/ogg for a voice-over (the default), video/webm,
 * video/x-matroska or video/mp4 for a screen or camera recording. Answers with the import
 * result, as an asset import does. Each upload is a new recording, so no Idempotency-Key
 * is used.
 */
export function recordingRoutes(service: RecordingService): LocalServiceRoute[] {
  return [
    defineRoute<LocalServiceContext>({
      method: "POST",
      path: "/api/projects/:projectId/recordings",
      rawBody: true,
      handler: async ({ request, params, signal, url }) => ({
        status: 201,
        body: await service.save(requireParam(params, "projectId"), {
          kind: recordingKind(url.searchParams.get("kind")),
          contentType: request.headers["content-type"],
          body: request,
          signal,
        }),
      }),
    }),
  ];
}

function recordingKind(value: string | null): RecordingKind {
  if (value === null) return "voice";
  if ((RECORDING_KINDS as readonly string[]).includes(value)) return value as RecordingKind;
  throw new ServiceError(
    400,
    SERVICE_ERROR_CODES.invalidRequest,
    "The recording kind must be voice, screen or camera.",
  );
}
