import type { MediaUrlResponseV1, ProjectSnapshotV1 } from "@opencut/contracts";

import type { ServiceClient } from "../api/service-client.js";

/** Links are renewed when less than this much time is left. */
export const MEDIA_URL_RENEW_MARGIN_MS = 5 * 60 * 1_000;

/**
 * Caches media links per asset. A link is requested again when it is close to expiry, or
 * when the asset's proxy status changed, so Preview switches to a newly ready proxy.
 * Assets that are missing get no link.
 */
export class MediaUrlCache {
  readonly #client: Pick<ServiceClient, "getMediaUrl">;
  readonly #now: () => number;
  readonly #entries = new Map<
    string,
    { readonly proxyStatus: string; readonly link: Promise<MediaUrlResponseV1> }
  >();
  #snapshot: ProjectSnapshotV1 | null = null;

  public constructor(client: Pick<ServiceClient, "getMediaUrl">, now: () => number = Date.now) {
    this.#client = client;
    this.#now = now;
  }

  public setSnapshot(snapshot: ProjectSnapshotV1): void {
    if (this.#snapshot?.projectId !== snapshot.projectId) this.#entries.clear();
    this.#snapshot = snapshot;
  }

  public async resolve(assetId: string): Promise<string | null> {
    const snapshot = this.#snapshot;
    const asset = snapshot?.assets[assetId];
    if (snapshot === null || asset === undefined || asset.availability !== "available") {
      return null;
    }
    const proxyStatus = asset.proxy?.status ?? "none";
    const cached = this.#entries.get(assetId);
    if (cached !== undefined && cached.proxyStatus === proxyStatus) {
      try {
        const link = await cached.link;
        if (Date.parse(link.expiresAt) - this.#now() > MEDIA_URL_RENEW_MARGIN_MS) return link.url;
      } catch {
        // Fall through and request a new link.
      }
    }
    const link = this.#client.getMediaUrl(snapshot.projectId, assetId);
    this.#entries.set(assetId, { proxyStatus, link });
    try {
      return (await link).url;
    } catch {
      this.#entries.delete(assetId);
      return null;
    }
  }
}
