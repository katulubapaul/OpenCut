import { chmod, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createProjectMediaPathPolicy, type MediaPathPolicy } from "../paths.js";

export interface TestWorkspace {
  readonly workspace: string;
  readonly projectRoot: string;
  readonly mediaRoot: string;
  readonly temporaryRoot: string;
  readonly proxyRoot: string;
  readonly snapshotRoot: string;
  readonly renderOutputRoot: string;
  readonly outsideRoot: string;
  readonly binRoot: string;
  readonly policy: MediaPathPolicy;
  writeFakeExecutable(tool: "ffmpeg" | "ffprobe"): Promise<string>;
  cleanup(): Promise<void>;
}

/** Creates a temporary project layout that mirrors @opencut/project-store conventions. */
export async function createTestWorkspace(): Promise<TestWorkspace> {
  const workspace = await realpath(await mkdtemp(join(tmpdir(), "opencut-media-process-")));
  const projectRoot = join(workspace, "projects", "project_1");
  const paths = {
    projectRoot,
    temporaryRoot: join(projectRoot, "temporary"),
    proxyRoot: join(projectRoot, "proxies"),
    snapshotRoot: join(projectRoot, "snapshots"),
    renderOutputRoot: join(projectRoot, "renders"),
  };
  const mediaRoot = join(workspace, "creator media");
  const outsideRoot = join(workspace, "outside");
  const binRoot = join(workspace, "bin");
  for (const directory of [...Object.values(paths), mediaRoot, outsideRoot, binRoot]) {
    await mkdir(directory, { recursive: true });
  }

  return {
    workspace,
    ...paths,
    mediaRoot,
    outsideRoot,
    binRoot,
    policy: createProjectMediaPathPolicy(paths, { mediaRoots: [mediaRoot] }),
    async writeFakeExecutable(tool) {
      const path = join(binRoot, process.platform === "win32" ? `${tool}.exe` : tool);
      await writeFile(path, "not a real executable");
      await chmod(path, 0o755);
      return path;
    },
    cleanup: () => rm(workspace, { recursive: true, force: true }),
  };
}
