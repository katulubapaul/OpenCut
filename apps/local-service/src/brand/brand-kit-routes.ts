import { readFile } from "node:fs/promises";
import { join } from "node:path";

import {
  BrandKitV1Schema,
  SaveBrandKitRequestV1Schema,
  type BrandKitV1,
  type SaveBrandKitRequestV1,
} from "@opencut/contracts";
import { writeFileAtomic } from "@opencut/project-store/snapshots";

import { defineRoute } from "../router.js";
import type { LocalServiceContext, LocalServiceRoute } from "../server.js";

/*
 * The brand kit (logo, colours, fonts, intro and outro) is kept for this computer in the
 * data folder, so it is the same in every Project and survives restarts. The browser's
 * own storage cannot do that in the desktop app: the service gets a new port, and so the
 * editor a new origin, at every launch.
 *
 * `GET /api/brand-kit` answers `{ brandKit }` (null before one is saved); `PUT` replaces it
 * (null removes it). Files in it are only paths; they are read when the kit is applied.
 */

export const BRAND_KIT_FILE = "brand-kit.json";

export class BrandKitStore {
  readonly #path: string;

  public constructor(dataRoot: string) {
    this.#path = join(dataRoot, BRAND_KIT_FILE);
  }

  public async load(): Promise<BrandKitV1 | null> {
    let text: string;
    try {
      text = await readFile(this.#path, "utf8");
    } catch {
      return null;
    }
    try {
      const parsed = BrandKitV1Schema.safeParse(JSON.parse(text));
      // A damaged file is treated as no kit, rather than blocking the editor.
      return parsed.success ? parsed.data : null;
    } catch {
      return null;
    }
  }

  public async save(brandKit: BrandKitV1 | null): Promise<void> {
    await writeFileAtomic(this.#path, `${JSON.stringify(brandKit, null, 2)}\n`);
  }
}

export function brandKitRoutes(store: BrandKitStore): LocalServiceRoute[] {
  return [
    defineRoute<LocalServiceContext>({
      method: "GET",
      path: "/api/brand-kit",
      handler: async () => ({ status: 200, body: { brandKit: await store.load() } }),
    }),
    defineRoute<LocalServiceContext, SaveBrandKitRequestV1>({
      method: "PUT",
      path: "/api/brand-kit",
      bodySchema: SaveBrandKitRequestV1Schema,
      handler: async ({ body }) => {
        await store.save(body.brandKit);
        return { status: 200, body: { brandKit: body.brandKit } };
      },
    }),
  ];
}
