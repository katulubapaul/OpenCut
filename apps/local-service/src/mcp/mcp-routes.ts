import {
  CreateMcpServerRequestV1Schema,
  McpActionRequestV1Schema,
  McpConsentRequestV1Schema,
  ProposeToolCallRequestV1Schema,
  ToolCallDecisionRequestV1Schema,
  type CreateMcpServerRequestV1,
  type McpConsentRequestV1,
  type ProposeToolCallRequestV1,
  type ToolCallDecisionRequestV1,
} from "@opencut/contracts";

import {
  assertKeysMatch,
  IDEMPOTENT_REPLAY_HEADER,
  readIdempotencyKey,
  requireParam,
} from "../projects/project-routes.js";
import { defineRoute } from "../router.js";
import type { LocalServiceContext, LocalServiceRoute } from "../server.js";
import type { McpService } from "./mcp-service.js";
import type { ToolCallService } from "./tool-call-service.js";

/**
 * MCP Server Registry routes. Mutations require the session token; those with a body
 * require an Idempotency-Key header equal to the body's `idempotencyKey`.
 *
 *   GET    /api/mcp/servers                                          -> { servers }
 *   POST   /api/mcp/servers                                          -> { server } (201)
 *   DELETE /api/mcp/servers/:serverId                                -> 204
 *   GET    /api/projects/:projectId/mcp/servers                      -> { servers }
 *   POST   /api/projects/:projectId/mcp/servers/:serverId/consent    -> { server }
 *   POST   /api/projects/:projectId/mcp/servers/:serverId/discover   -> { server }
 *   GET    /api/projects/:projectId/mcp/tool-calls                   -> { toolCalls }
 *   POST   /api/projects/:projectId/mcp/tool-calls                   -> { toolCall } (201)
 *   POST   /api/projects/:projectId/mcp/tool-calls/:callId/decision  -> { toolCall }
 *   POST   /api/projects/:projectId/mcp/tool-calls/:callId/cancel    -> { toolCall }
 */
export function mcpRoutes(service: McpService, toolCalls: ToolCallService): LocalServiceRoute[] {
  return [
    defineRoute<LocalServiceContext>({
      method: "GET",
      path: "/api/projects/:projectId/mcp/tool-calls",
      handler: ({ params }) => ({
        status: 200,
        body: { toolCalls: toolCalls.list(requireParam(params, "projectId")) },
      }),
    }),
    defineRoute<LocalServiceContext, ProposeToolCallRequestV1>({
      method: "POST",
      path: "/api/projects/:projectId/mcp/tool-calls",
      bodySchema: ProposeToolCallRequestV1Schema,
      handler: async ({ request, params, body }) => {
        assertKeysMatch(readIdempotencyKey(request), body.idempotencyKey, "idempotencyKey");
        const result = await toolCalls.propose(requireParam(params, "projectId"), body);
        return {
          status: result.status,
          body: result.body,
          ...(result.replayed ? { headers: { [IDEMPOTENT_REPLAY_HEADER]: "true" } } : {}),
        };
      },
    }),
    defineRoute<LocalServiceContext, ToolCallDecisionRequestV1>({
      method: "POST",
      path: "/api/projects/:projectId/mcp/tool-calls/:callId/decision",
      bodySchema: ToolCallDecisionRequestV1Schema,
      handler: ({ request, params, body }) => {
        assertKeysMatch(readIdempotencyKey(request), body.idempotencyKey, "idempotencyKey");
        const result = toolCalls.decide(
          requireParam(params, "projectId"),
          requireParam(params, "callId"),
          body,
        );
        return {
          status: 200,
          body: { toolCall: result.toolCall },
          ...(result.replayed ? { headers: { [IDEMPOTENT_REPLAY_HEADER]: "true" } } : {}),
        };
      },
    }),
    defineRoute<LocalServiceContext, { idempotencyKey: string }>({
      method: "POST",
      path: "/api/projects/:projectId/mcp/tool-calls/:callId/cancel",
      bodySchema: McpActionRequestV1Schema,
      handler: ({ request, params, body }) => {
        assertKeysMatch(readIdempotencyKey(request), body.idempotencyKey, "idempotencyKey");
        return {
          status: 200,
          body: {
            toolCall: toolCalls.cancel(
              requireParam(params, "projectId"),
              requireParam(params, "callId"),
            ),
          },
        };
      },
    }),
    defineRoute<LocalServiceContext>({
      method: "GET",
      path: "/api/mcp/servers",
      handler: () => ({ status: 200, body: { servers: service.listServers() } }),
    }),
    defineRoute<LocalServiceContext, CreateMcpServerRequestV1>({
      method: "POST",
      path: "/api/mcp/servers",
      bodySchema: CreateMcpServerRequestV1Schema,
      handler: async ({ request, body }) => {
        assertKeysMatch(readIdempotencyKey(request), body.idempotencyKey, "idempotencyKey");
        const result = await service.createServer(body);
        return {
          status: result.status,
          body: result.body,
          ...(result.replayed ? { headers: { [IDEMPOTENT_REPLAY_HEADER]: "true" } } : {}),
        };
      },
    }),
    defineRoute<LocalServiceContext>({
      method: "DELETE",
      path: "/api/mcp/servers/:serverId",
      handler: async ({ params }) => {
        await service.removeServer(requireParam(params, "serverId"));
        return { status: 204 };
      },
    }),
    defineRoute<LocalServiceContext>({
      method: "GET",
      path: "/api/projects/:projectId/mcp/servers",
      handler: ({ params }) => ({
        status: 200,
        body: { servers: service.listForProject(requireParam(params, "projectId")) },
      }),
    }),
    defineRoute<LocalServiceContext, McpConsentRequestV1>({
      method: "POST",
      path: "/api/projects/:projectId/mcp/servers/:serverId/consent",
      bodySchema: McpConsentRequestV1Schema,
      handler: async ({ request, params, body }) => {
        assertKeysMatch(readIdempotencyKey(request), body.idempotencyKey, "idempotencyKey");
        return {
          status: 200,
          body: {
            server: await service.decideConsent(
              requireParam(params, "projectId"),
              requireParam(params, "serverId"),
              body,
            ),
          },
        };
      },
    }),
    defineRoute<LocalServiceContext, { idempotencyKey: string }>({
      method: "POST",
      path: "/api/projects/:projectId/mcp/servers/:serverId/discover",
      bodySchema: McpActionRequestV1Schema,
      handler: async ({ request, params, body }) => {
        assertKeysMatch(readIdempotencyKey(request), body.idempotencyKey, "idempotencyKey");
        return {
          status: 200,
          body: {
            server: await service.discover(
              requireParam(params, "projectId"),
              requireParam(params, "serverId"),
            ),
          },
        };
      },
    }),
  ];
}
