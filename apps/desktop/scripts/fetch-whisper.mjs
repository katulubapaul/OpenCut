#!/usr/bin/env node
/*
 * Puts whisper.cpp (speech recognition on this computer) in apps/desktop/vendor/whisper/<linux|win>/
 * so the desktop packages ship it (see electron-builder.yml):
 *
 * - whisper-cli and its libraries, from one pinned whisper.cpp release build;
 * - the multilingual Whisper "base" model, quantized to 5 bits (60 MB);
 * - the Silero voice activity model (1 MB), which skips silence.
 *
 * Every download is checked against its SHA-256 before use.
 *
 *   node apps/desktop/scripts/fetch-whisper.mjs linux   # needs curl and tar
 *   node apps/desktop/scripts/fetch-whisper.mjs win     # needs curl and tar (Windows 10+)
 *
 * On Windows, the Microsoft C++ runtime DLLs whisper.cpp needs are copied from a Visual
 * Studio installation when there is one (GitHub's Windows runners have it), so the app
 * works on computers without the Visual C++ Redistributable.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const WHISPER_RELEASE = "b5907";
const WHISPER_COMMIT = "00c1630c14fc8fc187aa4c5ae3975d81ac2e6517";
const MODELS_COMMIT = "5359861c739e955e79d9a303bcbc70fb988958b1";
const VAD_COMMIT = "9ffd54a1e1ee413ddf265af9913beaf518d1639b";
const BUILDS = {
  linux: {
    file: "whisper-bin-ubuntu-x64.tar.gz",
    sha256: "a6199027fe5b4239c84171d2bca4c0ff44ec86a515494d5a39b237b212d429bd",
    folder: "whisper-bin-ubuntu-x64",
  },
  win: {
    file: "whisper-bin-x64.zip",
    sha256: "ecca07b277d943e9b9f4712856a144b857271a6b333104e511e1988e80db582b",
    folder: "Release",
  },
};
const MODEL = {
  url: `https://huggingface.co/ggerganov/whisper.cpp/resolve/${MODELS_COMMIT}/ggml-base-q5_1.bin`,
  name: "ggml-base-q5_1.bin",
  sha256: "422f1ae452ade6f30a004d7e5c6a43195e4433bc370bf23fac9cc591f01a8898",
};
// The Windows build has no LICENSE file, so it comes from the source at the same commit.
const LICENSE = {
  url: `https://api.github.com/repos/ggml-org/whisper.cpp/contents/LICENSE?ref=${WHISPER_COMMIT}`,
  sha256: "94f29bbed6a22c35b992c5c6ebf0e7c92f13b836b90f36f461c9cf2f0f1d010d",
};
const VAD = {
  url: `https://huggingface.co/ggml-org/whisper-vad/resolve/${VAD_COMMIT}/ggml-silero-v6.2.0.bin`,
  name: "ggml-silero-v6.2.0.bin",
  sha256: "2aa269b785eeb53a82983a20501ddf7c1d9c48e33ab63a41391ac6c9f7fb6987",
};

const platform = process.argv[2];
const build = BUILDS[platform];
if (build === undefined) {
  console.error("Usage: fetch-whisper.mjs linux|win");
  process.exit(2);
}

const system32 = join(process.env.SystemRoot ?? "C:\\Windows", "System32");
const curl = process.platform === "win32" ? join(system32, "curl.exe") : "curl";
const tar = process.platform === "win32" ? join(system32, "tar.exe") : "tar";

function download(url, path, sha256, headers = []) {
  console.log(`Downloading ${url}`);
  const extra = headers.flatMap((header) => ["-H", header]);
  execFileSync(
    curl,
    ["--fail", "--location", "--silent", "--show-error", ...extra, "-o", path, url],
    {
      stdio: "inherit",
    },
  );
  const actual = createHash("sha256").update(readFileSync(path)).digest("hex");
  if (actual !== sha256) throw new Error(`${url} has SHA-256 ${actual}, expected ${sha256}.`);
}

/** The newest Visual Studio C++ runtime folders (CRT and OpenMP) for x64, or null. */
function visualCppRuntime() {
  const roots = [process.env["ProgramFiles"], process.env["ProgramFiles(x86)"]].filter(Boolean);
  for (const root of roots) {
    const studio = join(root, "Microsoft Visual Studio");
    if (!existsSync(studio)) continue;
    for (const year of readdirSync(studio).sort().reverse()) {
      for (const edition of existsSync(join(studio, year)) ? readdirSync(join(studio, year)) : []) {
        const redist = join(studio, year, edition, "VC", "Redist", "MSVC");
        if (!existsSync(redist)) continue;
        for (const version of readdirSync(redist).sort().reverse()) {
          const x64 = join(redist, version, "x64");
          if (!existsSync(x64)) continue;
          const crt = readdirSync(x64).find((name) => /^Microsoft\.VC\d+\.CRT$/.test(name));
          const omp = readdirSync(x64).find((name) => /^Microsoft\.VC\d+\.OpenMP$/.test(name));
          if (crt !== undefined && omp !== undefined) return [join(x64, crt), join(x64, omp)];
        }
      }
    }
  }
  return null;
}

const target = join(dirname(fileURLToPath(import.meta.url)), "..", "vendor", "whisper", platform);
const work = mkdtempSync(join(tmpdir(), "opencut-whisper-"));
try {
  const archive = join(work, build.file);
  download(
    `https://github.com/ggml-org/whisper.cpp/releases/download/${WHISPER_RELEASE}/${build.file}`,
    archive,
    build.sha256,
  );
  execFileSync(tar, ["-xf", archive, "-C", work], { stdio: "inherit" });
  const folder = join(work, build.folder);

  rmSync(target, { recursive: true, force: true });
  mkdirSync(target, { recursive: true });
  for (const name of readdirSync(folder)) {
    const keep =
      platform === "win"
        ? name === "whisper-cli.exe" || name === "whisper.dll" || /^ggml.*\.dll$/.test(name)
        : name === "whisper-cli" ||
          /^lib(whisper|ggml|ggml-base)\.so\.\d+$/.test(name) ||
          /^libggml-cpu-[a-z0-9]+\.so$/.test(name);
    // Copies the file a link points to, under the name the program loads.
    if (keep) copyFileSync(join(folder, name), join(target, name));
  }
  if (platform === "linux") {
    // OpenMP comes with GCC and is on most Linux systems, but not all; ship the build
    // machine's copy (GCC runtime library exception) so whisper.cpp always starts.
    const gomp = ["/usr/lib/x86_64-linux-gnu/libgomp.so.1", "/usr/lib64/libgomp.so.1"].find(
      existsSync,
    );
    if (gomp === undefined) throw new Error("libgomp.so.1 was not found; install libgomp1.");
    copyFileSync(gomp, join(target, "libgomp.so.1"));
  } else {
    const runtime = visualCppRuntime();
    if (runtime === null) {
      console.warn(
        "Visual Studio was not found, so the C++ runtime DLLs are not bundled. The app then " +
          "needs the Visual C++ Redistributable on each computer.",
      );
    } else {
      for (const dir of runtime) {
        for (const name of readdirSync(dir)) {
          if (/^(msvcp140|vcruntime140|vcruntime140_1|vcomp140)\.dll$/i.test(name)) {
            copyFileSync(join(dir, name), join(target, name.toLowerCase()));
          }
        }
      }
    }
  }
  download(MODEL.url, join(target, MODEL.name), MODEL.sha256);
  download(VAD.url, join(target, VAD.name), VAD.sha256);
  download(LICENSE.url, join(target, "WHISPER-LICENSE.txt"), LICENSE.sha256, [
    "Accept: application/vnd.github.raw",
  ]);
  writeFileSync(
    join(target, "WHISPER-NOTICE.txt"),
    [
      "Speech recognition in OpenCut uses these files, which run only on this computer:",
      "",
      `- whisper.cpp release ${WHISPER_RELEASE} (MIT License, WHISPER-LICENSE.txt).`,
      `  Source: https://github.com/ggml-org/whisper.cpp/tree/${WHISPER_COMMIT}`,
      `- ${MODEL.name}: OpenAI's Whisper base model (MIT License), converted by whisper.cpp.`,
      `  https://huggingface.co/ggerganov/whisper.cpp/tree/${MODELS_COMMIT}`,
      `- ${VAD.name}: the Silero voice activity detector (MIT License).`,
      `  https://huggingface.co/ggml-org/whisper-vad/tree/${VAD_COMMIT}`,
      ...(platform === "linux"
        ? ["- libgomp.so.1: GCC's OpenMP library (GPL 3 with the GCC Runtime Library Exception)."]
        : ["- msvcp140, vcruntime140 and vcomp140: the Microsoft Visual C++ runtime."]),
      "",
    ].join("\n"),
  );
  console.log(`whisper.cpp ${WHISPER_RELEASE} and its models are in ${target}`);
} finally {
  rmSync(work, { recursive: true, force: true });
}
