import { existsSync } from "node:fs";
import { join } from "node:path";

/*
 * The environment the desktop app gives the Local Service. Settings the person set
 * themselves (OPENCUT_DATA_ROOT, OPENCUT_MEDIA_ROOTS, and the rest) are kept, so the
 * desktop app and `npm start` share projects in ~/.opencut by default.
 */

export interface ServiceEnvOptions {
  /** The desktop app's own environment. */
  readonly base: NodeJS.ProcessEnv;
  /** The built editor (`apps/editor-web/dist-app`). */
  readonly editorRoot: string;
  /**
   * A folder with FFmpeg and FFprobe shipped with the app, or null. When the programs are
   * there, they are used; otherwise the service finds them on PATH as usual.
   */
  readonly bundledToolsDir: string | null;
  /**
   * A folder with whisper.cpp (`whisper-cli`), its model and its voice activity model,
   * shipped with the app, or null. When they are there, speech recognition uses them.
   */
  readonly bundledWhisperDir?: string | null;
  readonly platform: NodeJS.Platform;
  /** True when the service runs on Electron's own Node.js (ELECTRON_RUN_AS_NODE). */
  readonly runAsNode: boolean;
}

export function serviceEnvironment(options: ServiceEnvOptions): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...options.base };
  // The service listens on loopback only, on a free port chosen at each launch, so a
  // second copy of OpenCut (or `npm start`) never collides with it.
  env.OPENCUT_HOST = "127.0.0.1";
  env.OPENCUT_PORT = "0";
  env.OPENCUT_EDITOR_ROOT = options.editorRoot;
  if (options.runAsNode) {
    // Also inherited by the media and render workers the service starts.
    env.ELECTRON_RUN_AS_NODE = "1";
  } else {
    delete env.ELECTRON_RUN_AS_NODE;
  }

  const executable = (name: string) => (options.platform === "win32" ? `${name}.exe` : name);
  if (options.bundledToolsDir !== null) {
    const ffmpeg = join(options.bundledToolsDir, executable("ffmpeg"));
    const ffprobe = join(options.bundledToolsDir, executable("ffprobe"));
    if (env.OPENCUT_FFMPEG_PATH === undefined && existsSync(ffmpeg)) {
      env.OPENCUT_FFMPEG_PATH = ffmpeg;
    }
    if (env.OPENCUT_FFPROBE_PATH === undefined && existsSync(ffprobe)) {
      env.OPENCUT_FFPROBE_PATH = ffprobe;
    }
  }
  const whisper = options.bundledWhisperDir ?? null;
  if (whisper !== null) {
    const files = {
      OPENCUT_WHISPER_PATH: join(whisper, executable("whisper-cli")),
      OPENCUT_WHISPER_MODEL: join(whisper, BUNDLED_WHISPER_MODEL),
      OPENCUT_WHISPER_VAD_MODEL: join(whisper, BUNDLED_VAD_MODEL),
    };
    // The person's own choices (for example a larger model) win over the bundled files.
    for (const [name, path] of Object.entries(files)) {
      if (env[name] === undefined && existsSync(path)) env[name] = path;
    }
  }
  return env;
}

/** The model files scripts/fetch-whisper.mjs puts next to whisper-cli. */
export const BUNDLED_WHISPER_MODEL = "ggml-base-q5_1.bin";
export const BUNDLED_VAD_MODEL = "ggml-silero-v6.2.0.bin";
