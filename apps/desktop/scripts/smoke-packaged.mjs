#!/usr/bin/env node
/*
 * Checks a packaged OpenCut before it is released: runs the Local Service from the
 * unpacked app on the app's own Electron (as the app does), then, through its HTTP API,
 * creates a project, imports a short video, exports it as an MP4, saves one frame as
 * a PNG, cleans up the sound, imports a one-page PDF as a slide (pdf.js on the
 * @napi-rs/canvas native module), and finds an email address on screen (Tesseract). This proves the packaged files, the native modules, the workers, and FFmpeg
 * (the bundled copy when there is one) work on this system.
 *
 * With a WAV file of speech as the second argument (whisper.cpp's samples/jfk.wav), it
 * also transcribes it with the bundled whisper.cpp and checks the words.
 *
 *   node apps/desktop/scripts/smoke-packaged.mjs apps/desktop/release/win-unpacked [jfk.wav]
 *
 * Needs no display. FFmpeg comes from the app's resources/ffmpeg folder, or from PATH.
 */
import { execFileSync, spawn } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const unpacked = resolve(process.argv[2] ?? "");
const windows = process.platform === "win32";
const executable = join(unpacked, windows ? "OpenCut.exe" : "opencut");
const resources = join(unpacked, "resources");
const modules = join(resources, "app", "node_modules", "@opencut");
const speech = process.argv[3] === undefined ? null : resolve(process.argv[3]);
const whisperDir = join(resources, "whisper");
const bundled = (name) => join(resources, "ffmpeg", windows ? `${name}.exe` : name);
const tool = (name) => (existsSync(bundled(name)) ? bundled(name) : name);

function fail(message) {
  console.error(`Smoke test failed: ${message}`);
  process.exit(1);
}

if (!existsSync(executable)) fail(`${executable} does not exist.`);
console.log(`FFmpeg: ${existsSync(bundled("ffmpeg")) ? "bundled" : "from PATH"}`);
console.log(execFileSync(tool("ffmpeg"), ["-hide_banner", "-version"]).toString().split("\n")[0]);

const root = mkdtempSync(join(tmpdir(), "opencut-smoke-"));
const media = join(root, "media");
const data = join(root, "data");
mkdirSync(media);
const clip = join(media, "lesson.mp4");
execFileSync(tool("ffmpeg"), [
  ...["-hide_banner", "-loglevel", "error", "-y"],
  ...["-f", "lavfi", "-i", "testsrc2=s=640x360:r=30:d=2"],
  ...["-f", "lavfi", "-i", "sine=f=440:d=2"],
  ...["-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", clip],
]);

/** A one-page 16:9 PDF with a blue box and a title in Helvetica (a standard PDF font). */
function writeSlidesPdf(path) {
  const stream =
    "0.2 0.4 1 rg 60 60 300 200 re f 0 0 0 rg BT /F1 48 Tf 60 420 Td (Fractions) Tj ET";
  const objects = [
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    `<< /Length ${String(stream.length)} >>\nstream\n${stream}\nendstream`,
    "<< /Type /Page /Parent 4 0 R /MediaBox [0 0 960 540] /Contents 2 0 R /Resources << /Font << /F1 1 0 R >> >> >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Catalog /Pages 4 0 R >>",
  ];
  let out = "%PDF-1.4\n";
  const offsets = objects.map((body, index) => {
    const offset = out.length;
    out += `${String(index + 1)} 0 obj\n${body}\nendobj\n`;
    return offset;
  });
  const xref = out.length;
  out += `xref\n0 6\n0000000000 65535 f \n`;
  out += offsets.map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`).join("");
  out += `trailer\n<< /Size 6 /Root 5 0 R >>\nstartxref\n${String(xref)}\n%%EOF\n`;
  writeFileSync(path, out, "latin1");
}
writeSlidesPdf(join(media, "slides.pdf"));

const env = {
  ...process.env,
  ELECTRON_RUN_AS_NODE: "1",
  OPENCUT_HOST: "127.0.0.1",
  OPENCUT_PORT: "0",
  OPENCUT_DATA_ROOT: data,
  OPENCUT_MEDIA_ROOTS: media,
  OPENCUT_EDITOR_ROOT: join(modules, "editor-web", "dist-app"),
  // CI runners have no keyring service.
  OPENCUT_SECRET_STORE: "memory",
};
if (existsSync(bundled("ffmpeg"))) {
  env.OPENCUT_FFMPEG_PATH = bundled("ffmpeg");
  env.OPENCUT_FFPROBE_PATH = bundled("ffprobe");
}
// As the desktop app sets them (apps/desktop/src/service-env.ts).
const whisperCli = join(whisperDir, windows ? "whisper-cli.exe" : "whisper-cli");
if (existsSync(whisperCli)) {
  env.OPENCUT_WHISPER_PATH = whisperCli;
  env.OPENCUT_WHISPER_MODEL = join(whisperDir, "ggml-base-q5_1.bin");
  env.OPENCUT_WHISPER_VAD_MODEL = join(whisperDir, "ggml-silero-v6.2.0.bin");
}
if (speech !== null) {
  if (!existsSync(whisperCli)) fail(`${whisperCli} does not exist.`);
  copyFileSync(speech, join(media, "speech.wav"));
}
const service = spawn(executable, [join(modules, "local-service", "dist", "main.js")], {
  env,
  stdio: ["ignore", "pipe", "pipe"],
  windowsHide: true,
});
let output = "";
service.stdout.on("data", (chunk) => (output += chunk));
service.stderr.on("data", (chunk) => (output += chunk));

let failed = false;
try {
  const link = await new Promise((done, reject) => {
    const timer = setTimeout(() => reject(new Error("the service did not start in 60 s")), 60_000);
    service.on("exit", (code) => reject(new Error(`the service exited with code ${code}`)));
    const check = () => {
      const match = /(http:\/\/127\.0\.0\.1:\d+)\/#session=([\w-]+)/.exec(output);
      if (match === null) return;
      clearTimeout(timer);
      done({ origin: match[1], token: match[2] });
    };
    service.stdout.on("data", check);
  });
  console.log(`Service started at ${link.origin}`);
  let keys = 0;
  /** Calls the API. Requests that have a body also get an Idempotency-Key header. */
  const call = async (method, path, body) => {
    const headers = { Authorization: `Bearer ${link.token}` };
    if (body !== undefined) {
      headers["Content-Type"] = "application/json";
      headers["Idempotency-Key"] =
        body.idempotencyKey ?? body.envelope?.idempotencyKey ?? `smoke-${String(++keys)}`;
    }
    const response = await fetch(`${link.origin}${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify({ schemaVersion: 1, ...body }),
    });
    const text = await response.text();
    if (!response.ok) throw new Error(`${method} ${path}: ${response.status} ${text}`);
    return JSON.parse(text);
  };

  const editor = await fetch(`${link.origin}/`);
  if (!editor.ok || !(await editor.text()).includes('<div id="root"')) {
    throw new Error("the editor page is not served");
  }
  console.log("Editor page served");

  let { snapshot } = await call("POST", "/api/projects", {
    name: "Smoke test",
    autosaveInactivityMs: 600_000,
  });
  const imported = await call("POST", `/api/projects/${snapshot.projectId}/assets`, {
    sourceUris: [clip],
    idempotencyKey: "import",
  });
  const asset = imported.accepted[0]?.asset;
  if (asset === undefined) throw new Error(`the import was rejected: ${JSON.stringify(imported)}`);
  console.log(`Imported ${asset.id}`);
  ({ snapshot } = await call("GET", `/api/projects/${snapshot.projectId}`));
  const videoTrack = snapshot.variants[snapshot.activeVariantId].tracks.find(
    (track) => track.kind === "video",
  );
  ({ snapshot } = await call("POST", `/api/projects/${snapshot.projectId}/commands`, {
    envelope: {
      id: "add-clip",
      idempotencyKey: "add-clip",
      expectedRevision: snapshot.revision,
      actor: "creator",
      command: {
        type: "add_clip",
        variantId: snapshot.activeVariantId,
        trackId: videoTrack.id,
        clip: {
          id: "clip",
          assetId: asset.id,
          timelineStartUs: 0,
          timelineDurationUs: 2_000_000,
          sourceStartUs: 0,
          sourceDurationUs: 2_000_000,
          transform: null,
          gain: 1,
          generatedContent: null,
        },
      },
    },
  }));

  const outputs = [];
  for (const stillAtUs of [null, 1_000_000]) {
    const { render } = await call("POST", `/api/projects/${snapshot.projectId}/renders`, {
      projectRevision: snapshot.revision,
      variantId: snapshot.activeVariantId,
      preset: "youtube",
      fileName: null,
      ...(stillAtUs === null ? {} : { stillAtUs }),
      idempotencyKey: `render-${String(stillAtUs)}`,
    });
    let job = render;
    const deadline = Date.now() + 180_000;
    while (!["completed", "failed", "cancelled"].includes(job.status)) {
      if (Date.now() > deadline) throw new Error(`${job.fileName} did not finish in 3 minutes`);
      await new Promise((done) => setTimeout(done, 500));
      ({ render: job } = await call(
        "GET",
        `/api/projects/${snapshot.projectId}/renders/${job.id}`,
      ));
    }
    if (job.status !== "completed") {
      throw new Error(`${job.fileName} ${job.status}: ${job.errorCode} ${job.errorMessage}`);
    }
    const path = join(data, "projects", snapshot.projectId, "renders", job.fileName);
    const streams = execFileSync(tool("ffprobe"), [
      ...["-v", "error", "-show_entries", "stream=codec_name,width,height"],
      ...["-of", "csv=p=0", path],
    ])
      .toString()
      .trim()
      .split(/\r?\n/)
      .join(" + ");
    console.log(`Exported ${job.fileName}: ${streams}, ${String(statSync(path).size)} bytes`);
    outputs.push(streams);
  }
  if (outputs[0] !== "h264,1920,1080 + aac" || outputs[1] !== "png,1920,1080") {
    throw new Error(`unexpected files: ${JSON.stringify(outputs)}`);
  }

  // Sound clean-up (the bundled RNNoise model and FFmpeg's filters) makes a cleaned copy.
  const cleaned = await call("POST", `/api/projects/${snapshot.projectId}/audio-cleanup`, {
    assetId: asset.id,
    noiseReduction: "medium",
    hum: "50",
    voiceClarity: true,
  });
  const cleanedAsset = cleaned.accepted[0]?.asset;
  const cleanedStreams = cleanedAsset?.probe.streams.map((stream) => stream.codec).join(" + ");
  if (cleanedStreams !== "h264 + flac") {
    throw new Error(`the cleaned copy is not right: ${JSON.stringify(cleaned)}`);
  }
  console.log(`Cleaned up the sound: ${cleanedStreams}`);

  // Slides from a PDF: pdf.js draws the page on @napi-rs/canvas (a native module).
  const slides = await call("POST", `/api/projects/${snapshot.projectId}/slides`, {
    sourceUri: join(media, "slides.pdf"),
  });
  const slideStream = slides.accepted[0]?.asset.probe.streams[0];
  const slideSummary = `${String(slideStream?.codec)},${String(slideStream?.width)},${String(slideStream?.height)}`;
  if (slides.accepted.length !== 1 || slideSummary !== "png,1920,1080") {
    throw new Error(`the slide is not right: ${JSON.stringify(slides)}`);
  }
  console.log(`Imported a slide from a PDF: ${slideSummary}`);

  // Finding private information: Tesseract (tesseract.js and its model) reads a frame.
  // Escaped for a filter option inside a filter graph, as render-graph's escapeFilterValue
  // does (Windows paths have a colon).
  const font = join(modules, "fonts", "files", "Inter.ttf")
    .replace(/\\/g, "/")
    .replace(/[\\':]/g, "\\$&")
    .replace(/[\\'[\],;]/g, "\\$&");
  const screen = join(media, "screen.mp4");
  execFileSync(tool("ffmpeg"), [
    ...["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi"],
    ...["-i", "color=c=0x1e1f29:s=1280x720:r=30:d=2"],
    ...[
      "-vf",
      `drawtext=fontfile=${font}:text='Signed in as maria.lopez@hillschool.org':fontsize=32:fontcolor=white:x=40:y=300`,
    ],
    ...["-c:v", "libx264", "-pix_fmt", "yuv420p", screen],
  ]);
  const screenImport = await call("POST", `/api/projects/${snapshot.projectId}/assets`, {
    sourceUris: [screen],
    idempotencyKey: "import-screen",
  });
  const screenAsset = screenImport.accepted[0]?.asset;
  if (screenAsset === undefined) throw new Error("the screen recording was rejected");
  const scan = await call("POST", `/api/projects/${snapshot.projectId}/privacy-scan`, {
    assetId: screenAsset.id,
    sourceStartUs: 0,
    sourceDurationUs: 2_000_000,
  });
  if (!scan.findings.some((finding) => finding.kind === "email")) {
    throw new Error(`the email was not found: ${JSON.stringify(scan)}`);
  }
  console.log(
    `Found private information: ${scan.findings.map((f) => f.kind).join(", ")} in ${String(scan.framesRead)} frame(s)`,
  );

  // Maths equations: MathJax typesets LaTeX and the picture is imported.
  const equation = await call("POST", `/api/projects/${snapshot.projectId}/equations`, {
    latex: "x = \\frac{-b \\pm \\sqrt{b^2-4ac}}{2a} + \\mathcal{A}",
    color: "#ffffff",
  });
  const equationStream = equation.accepted[0]?.asset.probe.streams[0];
  if (equation.accepted[0]?.asset.kind !== "image" || (equationStream?.width ?? 0) < 1000) {
    throw new Error(`the equation is not right: ${JSON.stringify(equation)}`);
  }
  console.log(
    `Made an equation: ${String(equationStream?.width)}x${String(equationStream?.height)}`,
  );

  if (speech !== null) {
    const { providers } = await call("GET", "/api/transcription/providers");
    const whisper = providers.find((provider) => provider.id === "whisper-local");
    if (whisper === undefined) throw new Error("speech recognition is not available");
    const speechImport = await call("POST", `/api/projects/${snapshot.projectId}/assets`, {
      sourceUris: [join(media, "speech.wav")],
      idempotencyKey: "import-speech",
    });
    const speechAsset = speechImport.accepted[0]?.asset;
    if (speechAsset === undefined) throw new Error("the speech file was rejected");
    const { consent } = await call(
      "POST",
      `/api/projects/${snapshot.projectId}/transcription-consents`,
      { providerId: whisper.id, assetId: speechAsset.id, ranges: [], idempotencyKey: "consent" },
    );
    let { transcription } = await call(
      "POST",
      `/api/projects/${snapshot.projectId}/transcriptions`,
      {
        assetId: speechAsset.id,
        ranges: consent.ranges,
        language: "en",
        consentRecordId: consent.id,
        idempotencyKey: "transcribe",
      },
    );
    const started = Date.now();
    while (!["completed", "partial", "failed", "cancelled"].includes(transcription.status)) {
      if (Date.now() - started > 300_000) throw new Error("transcription took over 5 minutes");
      await new Promise((done) => setTimeout(done, 1_000));
      ({ transcription } = await call(
        "GET",
        `/api/projects/${snapshot.projectId}/transcriptions/${transcription.id}`,
      ));
    }
    if (transcription.status !== "completed") {
      throw new Error(`transcription ${transcription.status}: ${transcription.errorMessage}`);
    }
    ({ snapshot } = await call("GET", `/api/projects/${snapshot.projectId}`));
    const words = snapshot.transcripts[transcription.transcriptId].segments.flatMap(
      (segment) => segment.words,
    );
    const text = words.map((word) => word.text.toLowerCase().replace(/[^a-z]/g, "")).join(" ");
    console.log(`Transcribed in ${String(Math.round((Date.now() - started) / 1000))} s: ${text}`);
    if (!text.includes("ask not what your country can do for you")) {
      throw new Error("the transcript does not have the spoken words");
    }
  }
  console.log("Smoke test passed");
} catch (error) {
  failed = true;
  console.error(`Smoke test failed: ${error instanceof Error ? error.message : String(error)}`);
  console.error("Service output:\n" + output);
} finally {
  service.kill();
  await new Promise((done) => setTimeout(done, 1_000));
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
}
process.exit(failed ? 1 : 0);
