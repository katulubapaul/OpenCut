import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  EducationEditPlanner,
  FakePlanningProvider,
  FakeTranscriptionProvider,
} from "@opencut/ai-orchestrator";
import { KeyringSecretStore, MemorySecretStore } from "@opencut/mcp-host";
import { createMediaProcessAdapters, trackSubjectWithFfmpeg } from "@opencut/media-process";
import { createForkedRenderWorkerLauncher } from "@opencut/render-worker";
import { createForkedMediaWorkerLauncher } from "@opencut/media-worker";

import {
  isServiceShutdownMessage,
  SERVICE_READY_MESSAGE,
  type ServiceReadyMessage,
} from "./parent-messages.js";
import { startProjectService } from "./projects/project-api.js";
import { WhisperCppProvider } from "./transcription/whisper-provider.js";
import type { LocalServiceLogger } from "./server.js";

const logger: LocalServiceLogger = {
  info: (message, fields) => console.info(message, fields ?? ""),
  warn: (message, fields) => console.warn(message, fields ?? ""),
  error: (message, fields) => console.error(message, fields ?? ""),
};

/**
 * whisper.cpp, from OPENCUT_WHISPER_PATH (the whisper-cli program) and OPENCUT_WHISPER_MODEL
 * (a ggml model file), plus OPENCUT_WHISPER_VAD_MODEL (a Silero voice activity model) when
 * set. None, with a warning, when a file is missing.
 */
function whisperProviders(): WhisperCppProvider[] {
  const executablePath = process.env.OPENCUT_WHISPER_PATH;
  const modelPath = process.env.OPENCUT_WHISPER_MODEL;
  if (executablePath === undefined && modelPath === undefined) return [];
  const vadModelPath = process.env.OPENCUT_WHISPER_VAD_MODEL ?? null;
  const missing = [executablePath, modelPath, vadModelPath].filter(
    (path): path is string | undefined =>
      path !== null && (path === undefined || !existsSync(path)),
  );
  if (executablePath === undefined || modelPath === undefined || missing.length > 0) {
    logger.warn(
      "Speech recognition is off: set OPENCUT_WHISPER_PATH and OPENCUT_WHISPER_MODEL to existing files.",
    );
    return [];
  }
  return [new WhisperCppProvider({ executablePath, modelPath, vadModelPath })];
}

function parsePort(value: string | undefined): number {
  if (value === undefined || value === "") {
    return 0;
  }
  const port = Number(value);
  if (!Number.isInteger(port) || port < 0 || port > 65_535) {
    throw new RangeError("OPENCUT_PORT must be an integer between 0 and 65535.");
  }
  return port;
}

function parseConcurrency(value: string | undefined): number {
  if (value === undefined || value === "") {
    return 1;
  }
  const concurrency = Number(value);
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 4) {
    throw new RangeError("OPENCUT_MEDIA_JOB_CONCURRENCY must be an integer between 1 and 4.");
  }
  return concurrency;
}

/**
 * The editor's production build: OPENCUT_EDITOR_ROOT, or the build next to this package
 * in the repository. Null when there is no build, so only the API is served.
 */
function editorRoot(): string | null {
  const configured = process.env.OPENCUT_EDITOR_ROOT;
  const root =
    configured !== undefined && configured !== ""
      ? resolve(configured)
      : resolve(dirname(fileURLToPath(import.meta.url)), "../../editor-web/dist-app");
  return existsSync(join(root, "index.html")) ? root : null;
}

async function main(): Promise<void> {
  const allowedOrigins = (process.env.OPENCUT_ALLOWED_ORIGINS ?? "")
    .split(",")
    .map((origin) => origin.trim())
    .filter((origin) => origin.length > 0);

  // Directories the Creator may import media from. Defaults to the home directory.
  const mediaRoots = (process.env.OPENCUT_MEDIA_ROOTS ?? homedir())
    .split(delimiter)
    .map((root) => root.trim())
    .filter((root) => root.length > 0)
    .map((root) => resolve(root));

  const editor = editorRoot();
  const media = createMediaProcessAdapters({
    ffprobePath: process.env.OPENCUT_FFPROBE_PATH || undefined,
    ffmpegPath: process.env.OPENCUT_FFMPEG_PATH || undefined,
  });
  const { handle: service } = await startProjectService(
    {
      dataRoot: process.env.OPENCUT_DATA_ROOT ?? join(homedir(), ".opencut"),
      ...(editor === null ? {} : { editorRoot: editor }),
      host: process.env.OPENCUT_HOST ?? "127.0.0.1",
      port: parsePort(process.env.OPENCUT_PORT),
      allowedOrigins,
      logger,
    },
    {
      assetImport: {
        // Without OPENCUT_FFPROBE_PATH, ffprobe is searched on PATH. When it is missing,
        // imports fail with MEDIA_BINARY_MISSING and the rest of the service keeps working.
        media,
        mediaRoots,
      },
      // Each export runs in its own Render Worker process.
      renders: {
        launcher: createForkedRenderWorkerLauncher({
          tools: {
            ffmpegPath: process.env.OPENCUT_FFMPEG_PATH || null,
            ffprobePath: process.env.OPENCUT_FFPROBE_PATH || null,
          },
        }),
      },
      // Automatic reframing follows subjects with FFmpeg on this computer.
      // Voice-over recordings are saved with the same FFmpeg.
      recordings: { media },
      reframe: { tracker: (request) => trackSubjectWithFfmpeg(media, request) },
      mediaJobs: {
        // Each job runs in its own worker process. Without FFmpeg, jobs fail with
        // MEDIA_BINARY_MISSING and Preview keeps using the Source Assets.
        launcher: createForkedMediaWorkerLauncher({
          tools: {
            ffmpegPath: process.env.OPENCUT_FFMPEG_PATH || null,
            ffprobePath: process.env.OPENCUT_FFPROBE_PATH || null,
          },
        }),
        concurrency: parseConcurrency(process.env.OPENCUT_MEDIA_JOB_CONCURRENCY),
      },
      ai: {
        // The built-in education planner runs on this computer and sends nothing.
        // OPENCUT_AI_PROVIDER=fake also enables a scripted test planner. No AI service is
        // bundled yet.
        providers: [
          new EducationEditPlanner(),
          ...(process.env.OPENCUT_AI_PROVIDER === "fake" ? [new FakePlanningProvider()] : []),
        ],
      },
      mcp: {
        // MCP Credentials live in the system credential store. OPENCUT_SECRET_STORE=memory
        // keeps them in memory instead (for machines without one); they are then lost
        // when OpenCut stops.
        secrets:
          process.env.OPENCUT_SECRET_STORE === "memory"
            ? new MemorySecretStore()
            : new KeyringSecretStore("OpenCut"),
      },
      transcription: {
        // Speech recognition on this computer when whisper.cpp and a model are set up (the
        // desktop app ships both). OPENCUT_TRANSCRIPTION_PROVIDER=fake adds a local test
        // provider that returns placeholder words.
        providers: [
          ...whisperProviders(),
          ...(process.env.OPENCUT_TRANSCRIPTION_PROVIDER === "fake"
            ? [new FakeTranscriptionProvider()]
            : []),
        ],
      },
    },
  );

  // Started by the desktop app (or another parent) over an IPC channel: the parent gets
  // the address and token privately and opens the window itself, so the token is not
  // written to the output, which may be kept in logs.
  const parent = process.send === undefined ? null : process;
  if (parent !== null) {
    const ready: ServiceReadyMessage = {
      type: SERVICE_READY_MESSAGE,
      origin: service.origin,
      sessionToken: service.sessionToken,
      editor: editor !== null,
    };
    parent.send?.(ready);
    process.stdout.write(`OpenCut is running at ${service.origin}.\n`);
  } else if (editor === null) {
    // The token travels in the URL fragment, which browsers never send to servers or proxies.
    process.stdout.write(
      "The editor is not built, so only the API is available. Run `npm run build:app` " +
        "to build it, or start the development editor and open it with this session:\n" +
        `  #session=${service.sessionToken}\n`,
    );
  } else {
    process.stdout.write(
      `OpenCut is running. Open ${service.origin}/#session=${service.sessionToken}\n`,
    );
  }

  let stopping = false;
  const stop = (signal: NodeJS.Signals | "parent-request" | "parent-gone"): void => {
    if (stopping) {
      return;
    }
    stopping = true;
    logger.info("Received shutdown signal", { signal });
    service.close().then(
      () => process.exit(0),
      () => process.exit(1),
    );
  };

  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  if (parent !== null) {
    // Signals cannot end a process gracefully on Windows, so the parent asks by message.
    // Autosaves are flushed and the clean-shutdown marker is written, as for SIGTERM.
    process.on("message", (message: unknown) => {
      if (isServiceShutdownMessage(message)) stop("parent-request");
    });
    // The parent ended without asking (it crashed or was killed): do not keep running.
    process.once("disconnect", () => stop("parent-gone"));
  }
}

main().catch((error: unknown) => {
  logger.error("Local service failed to start", {
    errorName: error instanceof Error ? error.name : "unknown",
    message: error instanceof Error ? error.message : undefined,
  });
  process.exit(1);
});
