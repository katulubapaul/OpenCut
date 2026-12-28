import { randomUUID } from "node:crypto";
import { open, rename, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

/** The file operations writeFileAtomic uses. Tests substitute failing implementations. */
export interface AtomicWriteFileHandle {
  writeFile(data: Uint8Array): Promise<void>;
  sync(): Promise<void>;
  close(): Promise<void>;
}

export interface AtomicWriteFileSystem {
  open(path: string, flags: string, mode?: number): Promise<AtomicWriteFileHandle>;
  rename(from: string, to: string): Promise<void>;
  rm(path: string, options: { force: boolean }): Promise<void>;
}

export const nodeAtomicWriteFileSystem: AtomicWriteFileSystem = {
  open: (path, flags, mode) => open(path, flags, mode),
  rename: (from, to) => rename(from, to),
  rm: (path, options) => rm(path, options),
};

export interface AtomicWriteOptions {
  readonly fs?: AtomicWriteFileSystem;
  /** Permission bits for a new file. Defaults to owner read and write. */
  readonly mode?: number;
}

export const TEMPORARY_FILE_SUFFIX = ".tmp";

/** Windows reports these when antivirus or sync tools briefly hold a file open. */
const TRANSIENT_RENAME_CODES = new Set(["EPERM", "EACCES", "EBUSY"]);
const RENAME_ATTEMPTS = 4;

function errorCode(error: unknown): string | undefined {
  return error instanceof Error && "code" in error && typeof error.code === "string"
    ? error.code
    : undefined;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function renameWithRetry(fs: AtomicWriteFileSystem, from: string, to: string): Promise<void> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      await fs.rename(from, to);
      return;
    } catch (error) {
      const code = errorCode(error);
      if (attempt >= RENAME_ATTEMPTS || code === undefined || !TRANSIENT_RENAME_CODES.has(code)) {
        throw error;
      }
      await delay(10 * attempt);
    }
  }
}

/** Flushes the directory entry so the rename survives power loss where the OS allows it. */
async function syncDirectory(fs: AtomicWriteFileSystem, directory: string): Promise<void> {
  let handle: AtomicWriteFileHandle | undefined;
  try {
    handle = await fs.open(directory, "r");
    await handle.sync();
  } catch {
    // Windows cannot fsync directories; the rename itself is still atomic.
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

/**
 * Writes `data` to `targetPath` so the target either keeps its previous state or holds the
 * complete new contents. Data goes to a uniquely named temporary file in the same directory,
 * is flushed to disk, and is then renamed over the target. On any failure the temporary file
 * is removed and the target name is never created with partial contents.
 */
export async function writeFileAtomic(
  targetPath: string,
  data: string | Uint8Array,
  options: AtomicWriteOptions = {},
): Promise<void> {
  const fs = options.fs ?? nodeAtomicWriteFileSystem;
  const directory = dirname(targetPath);
  const temporaryPath = join(
    directory,
    `.${basename(targetPath)}.${randomUUID()}${TEMPORARY_FILE_SUFFIX}`,
  );
  const bytes = typeof data === "string" ? Buffer.from(data, "utf8") : data;

  try {
    // "wx" fails if the name exists, so another writer's temporary file is never reused.
    const handle = await fs.open(temporaryPath, "wx", options.mode ?? 0o600);
    let writeError: unknown = null;
    try {
      await handle.writeFile(bytes);
      await handle.sync();
    } catch (error) {
      writeError = error;
    }
    try {
      await handle.close();
    } catch (error) {
      writeError ??= error;
    }
    if (writeError !== null) throw writeError;

    await renameWithRetry(fs, temporaryPath, targetPath);
  } catch (error) {
    await fs.rm(temporaryPath, { force: true }).catch(() => undefined);
    throw error;
  }

  await syncDirectory(fs, directory);
}
