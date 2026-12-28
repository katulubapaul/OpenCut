import { defineRoute } from "../router.js";
import { requireParam } from "../projects/project-routes.js";
import type { LocalServiceContext, LocalServiceRoute } from "../server.js";
import type { MediaAccess } from "./media-access.js";

/**
 * Media routes for Preview.
 *
 *   GET /api/projects/:projectId/assets/:assetId/media-url   (session token) -> MediaUrlResponseV1
 *   GET /api/projects/:projectId/assets/:assetId/thumbnail-url (session token) -> DerivedMediaUrlResponseV1
 *   GET /api/projects/:projectId/assets/:assetId/waveform-url  (session token) -> DerivedMediaUrlResponseV1
 *   GET /api/media/:token                                     (signed link)   -> file bytes, ranges
 *
 * The second route is `public` because media elements cannot send the session token;
 * the signed, expiring link in the path is its authorization. Loopback, Host, and
 * Origin checks still apply to it.
 */
export function mediaRoutes(access: MediaAccess): LocalServiceRoute[] {
  return [
    defineRoute<LocalServiceContext>({
      method: "GET",
      path: "/api/projects/:projectId/assets/:assetId/media-url",
      handler: ({ params }) => ({
        status: 200,
        body: access.issueLink(requireParam(params, "projectId"), requireParam(params, "assetId")),
      }),
    }),
    ...(["thumbnail", "waveform"] as const).map((kind) =>
      defineRoute<LocalServiceContext>({
        method: "GET",
        path: `/api/projects/:projectId/assets/:assetId/${kind}-url`,
        handler: ({ params }) => ({
          status: 200,
          body: access.issueDerivedLink(
            requireParam(params, "projectId"),
            requireParam(params, "assetId"),
            kind,
          ),
        }),
      }),
    ),
    defineRoute<LocalServiceContext>({
      method: "GET",
      path: "/api/media/:token",
      auth: "public",
      handler: async ({ params, request }) => {
        const range = request.headers.range;
        const file = await access.open(
          requireParam(params, "token"),
          typeof range === "string" ? range : undefined,
          request.method === "HEAD",
        );
        return {
          status: file.status,
          headers: file.headers,
          ...(file.stream === null ? {} : { stream: file.stream }),
        };
      },
    }),
  ];
}
