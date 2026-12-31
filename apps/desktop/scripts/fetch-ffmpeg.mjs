#!/usr/bin/env node
/*
 * Puts FFmpeg and FFprobe in apps/desktop/vendor/ffmpeg/<linux|win>/ so the desktop
 * packages ship them (see electron-builder.yml). The build is pinned: one FFmpeg 8.1
 * release build from BtbN/FFmpeg-Builds (GPL, shared libraries), checked against its
 * SHA-256 before use.
 *
 *   node apps/desktop/scripts/fetch-ffmpeg.mjs linux   # needs curl, tar, and patchelf
 *   node apps/desktop/scripts/fetch-ffmpeg.mjs win     # needs curl and tar (Windows 10+)
 *
 * Next to the programs it writes FFMPEG-LICENSE.txt (the build's licence) and
 * FFMPEG-SOURCE.txt (where the matching source code is), which the GPL requires to
 * travel with the programs.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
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

const RELEASE = "autobuild-2026-12-30-12-43";
const VERSION = "n8.1.4-54-gc9f829d653";
const FFMPEG_COMMIT = "c9f829d6537c35a5754b54464cc884e3ad4b69ac";
const BUILD_SCRIPTS_COMMIT = "f9657781b2b015692f7de1cbb54cb5a8301eb323";
const BUILDS = {
  linux: {
    file: `ffmpeg-${VERSION}-linux64-gpl-shared-8.1.tar.xz`,
    sha256: "5f7588b1031db32f98703dfe3dadbcbe274f9e793eac88408ecaeb7dddc80a55",
  },
  win: {
    file: `ffmpeg-${VERSION}-win64-gpl-shared-8.1.zip`,
    sha256: "e67fddd7208080ca01de64b7b7f483b1ed501ba12f8642bbf77f73f1487bfec8",
  },
};

const platform = process.argv[2];
const build = BUILDS[platform];
if (build === undefined) {
  console.error("Usage: fetch-ffmpeg.mjs linux|win");
  process.exit(2);
}

// On Windows, use the system's curl and tar (bsdtar, which reads .zip): a Git Bash on PATH
// has a GNU tar that does not.
const system32 = join(process.env.SystemRoot ?? "C:\\Windows", "System32");
const curl = process.platform === "win32" ? join(system32, "curl.exe") : "curl";
const tar = process.platform === "win32" ? join(system32, "tar.exe") : "tar";

const target = join(dirname(fileURLToPath(import.meta.url)), "..", "vendor", "ffmpeg", platform);
const work = mkdtempSync(join(tmpdir(), "opencut-ffmpeg-"));
try {
  const archive = join(work, build.file);
  const url = `https://github.com/BtbN/FFmpeg-Builds/releases/download/${RELEASE}/${build.file}`;
  console.log(`Downloading ${url}`);
  execFileSync(curl, ["--fail", "--location", "--silent", "--show-error", "-o", archive, url], {
    stdio: "inherit",
  });
  const sha256 = createHash("sha256").update(readFileSync(archive)).digest("hex");
  if (sha256 !== build.sha256) {
    throw new Error(`${build.file} has SHA-256 ${sha256}, expected ${build.sha256}.`);
  }
  execFileSync(tar, ["-xf", archive, "-C", work], { stdio: "inherit" });
  const folder = join(work, build.file.replace(/\.(tar\.xz|zip)$/, ""));

  rmSync(target, { recursive: true, force: true });
  mkdirSync(target, { recursive: true });
  if (platform === "win") {
    // The programs and the DLLs they load, all in one folder (ffplay is not needed).
    for (const name of readdirSync(join(folder, "bin"))) {
      if (name === "ffmpeg.exe" || name === "ffprobe.exe" || name.endsWith(".dll")) {
        copyFileSync(join(folder, "bin", name), join(target, name));
      }
    }
  } else {
    copyFileSync(join(folder, "bin", "ffmpeg"), join(target, "ffmpeg"));
    copyFileSync(join(folder, "bin", "ffprobe"), join(target, "ffprobe"));
    // One file per library, under the name the programs load (libavcodec.so.62).
    for (const name of readdirSync(join(folder, "lib"))) {
      if (/^lib[a-z]+\.so\.\d+$/.test(name)) {
        copyFileSync(join(folder, "lib", name), join(target, name));
      }
    }
    // The programs look for the libraries in ../lib; here they sit next to them.
    for (const program of ["ffmpeg", "ffprobe"]) {
      execFileSync("patchelf", ["--force-rpath", "--set-rpath", "$ORIGIN", join(target, program)]);
    }
  }
  copyFileSync(join(folder, "LICENSE.txt"), join(target, "FFMPEG-LICENSE.txt"));
  writeFileSync(
    join(target, "FFMPEG-SOURCE.txt"),
    [
      `The FFmpeg programs and libraries in this folder are FFmpeg ${VERSION}, built by`,
      `BtbN/FFmpeg-Builds (release ${RELEASE}, file ${build.file}).`,
      "They are licensed under the GNU General Public License version 3 (FFMPEG-LICENSE.txt).",
      "",
      "Source code:",
      `- FFmpeg: https://github.com/FFmpeg/FFmpeg/tree/${FFMPEG_COMMIT}`,
      `- The build scripts, with the exact version of every library in the build:`,
      `  https://github.com/BtbN/FFmpeg-Builds/tree/${BUILD_SCRIPTS_COMMIT}`,
      "- An FFmpeg source archive is also attached to each OpenCut release on GitHub:",
      "  https://github.com/katulubapaul/OpenCut/releases",
      "",
      "OpenCut runs these programs as separate processes. OpenCut itself is under the MIT",
      "License.",
      "",
    ].join("\n"),
  );
  console.log(`FFmpeg ${VERSION} is in ${target}`);
} finally {
  rmSync(work, { recursive: true, force: true });
}
