import type { IncomingMessage } from "node:http";

import {
  ApplyCommandRequestV1Schema,
  CreateProjectRequestV1Schema,
  HistoryRequestV1Schema,
  ImportAssetsRequestV1Schema,
  SaveProjectRequestV1Schema,
  type ApplyCommandRequestV1,
  type CreateProjectRequestV1,
  type ImportAssetsRequestV1,
} from "@opencut/contracts";
import type { z } from "zod";

import { SERVICE_ERROR_CODES, ServiceError } from "../errors.js";
import { defineRoute, type RouteResponse } from "../router.js";
import type { LocalServiceContext, LocalServiceRoute } from "../server.js";
import type { MutationResult, ProjectService } from "./project-service.js";

type HistoryRequestBody = z.infer<typeof HistoryRequestV1Schema>;

export const IDEMPOTENCY_KEY_HEADER = "idempotency-key";
/** Set on responses that replay a previously completed request. */
export const IDEMPOTENT_REPLAY_HEADER = "Idempotent-Replayed";

/** Visible ASCII without commas, so a repeated header (joined with ", ") is rejected. */
const IDEMPOTENCY_KEY_PATTERN = /^[\x21-\x2B\x2D-\x7E]{1,512}$/;

/** Reads the required Idempotency-Key header of a mutating request. */
export function readIdempotencyKey(request: IncomingMessage): string {
  const value = request.headers[IDEMPOTENCY_KEY_HEADER];
  if (value === undefined || value === "") {
    throw new ServiceError(
      400,
      SERVICE_ERROR_CODES.idempotencyKeyRequired,
      "This request requires an Idempotency-Key header.",
    );
  }
  if (typeof value !== "string" || !IDEMPOTENCY_KEY_PATTERN.test(value)) {
    throw new ServiceError(
      400,
      SERVICE_ERROR_CODES.idempotencyKeyInvalid,
      "The Idempotency-Key header must be 1 to 512 visible ASCII characters without commas.",
    );
  }
  return value;
}

export function assertKeysMatch(headerKey: string, bodyKey: string, field: string): void {
  if (headerKey !== bodyKey) {
    throw new ServiceError(
      400,
      SERVICE_ERROR_CODES.idempotencyKeyMismatch,
      `The Idempotency-Key header must equal ${field}.`,
    );
  }
}

function mutationResponse<T>(result: MutationResult<T>): RouteResponse {
  return {
    status: result.status,
    body: result.body,
    ...(result.replayed ? { headers: { [IDEMPOTENT_REPLAY_HEADER]: "true" } } : {}),
  };
}

export function requireParam(params: Readonly<Record<string, string>>, name: string): string {
  const value = params[name];
  if (value === undefined) {
    throw new ServiceError(
      400,
      SERVICE_ERROR_CODES.invalidPathParameter,
      "A URL path parameter is invalid.",
    );
  }
  return value;
}

/**
 * REST routes for Project creation, loading, asset import, commands, undo, redo, save,
 * and the trash.
 */
export function projectRoutes(service: ProjectService): LocalServiceRoute[] {
  const historyRoute = (action: "undo" | "redo"): LocalServiceRoute =>
    defineRoute<LocalServiceContext, HistoryRequestBody>({
      method: "POST",
      path: `/api/projects/:projectId/history/${action}`,
      bodySchema: HistoryRequestV1Schema,
      handler: ({ request, params, body }) => {
        const key = readIdempotencyKey(request);
        assertKeysMatch(key, body.idempotencyKey, "idempotencyKey");
        const projectId = requireParam(params, "projectId");
        return mutationResponse(
          action === "undo" ? service.undo(projectId, body) : service.redo(projectId, body),
        );
      },
    });

  return [
    defineRoute<LocalServiceContext>({
      method: "GET",
      path: "/api/projects",
      handler: () => ({ status: 200, body: { projects: service.listProjects() } }),
    }),

    defineRoute<LocalServiceContext, CreateProjectRequestV1>({
      method: "POST",
      path: "/api/projects",
      bodySchema: CreateProjectRequestV1Schema,
      handler: async ({ request, body }) => {
        const key = readIdempotencyKey(request);
        return mutationResponse(await service.createProject(body, key));
      },
    }),

    defineRoute<LocalServiceContext>({
      method: "GET",
      path: "/api/projects/:projectId",
      handler: async ({ params }) => ({
        status: 200,
        body: {
          snapshot: await service.loadProjectWithSourceAvailability(
            requireParam(params, "projectId"),
          ),
        },
      }),
    }),

    defineRoute<LocalServiceContext, ApplyCommandRequestV1>({
      method: "POST",
      path: "/api/projects/:projectId/commands",
      bodySchema: ApplyCommandRequestV1Schema,
      handler: ({ request, params, body }) => {
        const key = readIdempotencyKey(request);
        assertKeysMatch(key, body.envelope.idempotencyKey, "envelope.idempotencyKey");
        return mutationResponse(service.applyCommand(requireParam(params, "projectId"), body, key));
      },
    }),

    defineRoute<LocalServiceContext, ImportAssetsRequestV1>({
      method: "POST",
      path: "/api/projects/:projectId/assets",
      bodySchema: ImportAssetsRequestV1Schema,
      handler: async ({ request, params, body, signal }) => {
        const key = readIdempotencyKey(request);
        assertKeysMatch(key, body.idempotencyKey, "idempotencyKey");
        return mutationResponse(
          await service.importAssets(requireParam(params, "projectId"), body, signal),
        );
      },
    }),

    historyRoute("undo"),
    historyRoute("redo"),

    defineRoute<LocalServiceContext, HistoryRequestBody>({
      method: "POST",
      path: "/api/projects/:projectId/save",
      bodySchema: SaveProjectRequestV1Schema,
      handler: async ({ request, params, body }) => {
        const key = readIdempotencyKey(request);
        assertKeysMatch(key, body.idempotencyKey, "idempotencyKey");
        return mutationResponse(await service.save(requireParam(params, "projectId"), body));
      },
    }),

    // The trash. Moving to and from it repeats safely, so no Idempotency-Key is needed.
    defineRoute<LocalServiceContext>({
      method: "GET",
      path: "/api/trash",
      handler: async () => ({ status: 200, body: { projects: await service.listTrash() } }),
    }),

    defineRoute<LocalServiceContext>({
      method: "POST",
      path: "/api/projects/:projectId/trash",
      handler: ({ params }) => {
        const projectId = requireParam(params, "projectId");
        service.trashProject(projectId);
        return { status: 200, body: { projectId, trashed: true } };
      },
    }),

    defineRoute<LocalServiceContext>({
      method: "POST",
      path: "/api/projects/:projectId/restore",
      handler: ({ params }) => ({
        status: 200,
        body: { project: service.restoreProject(requireParam(params, "projectId")) },
      }),
    }),

    defineRoute<LocalServiceContext>({
      method: "DELETE",
      path: "/api/projects/:projectId",
      handler: async ({ params }) => {
        const projectId = requireParam(params, "projectId");
        await service.deleteProjectPermanently(projectId);
        return { status: 200, body: { projectId, deleted: true } };
      },
    }),
  ];
}
