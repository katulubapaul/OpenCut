/*
 * Transcription through the local service (Requirements 3.1, 3.6, 10.1, 10.2): consent,
 * first-transfer notice, audio extraction through the media job queue, chunked provider
 * calls with only audio and language, partial results, failed ranges, and recovery.
 */
import { chmod, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  CONTRACT_SCHEMA_VERSION,
  TranscriptionConsentResponseV1Schema,
  TranscriptionListResponseV1Schema,
  TranscriptionProvidersResponseV1Schema,
  TranscriptionResponseV1Schema,
  type ProjectSnapshotV1,
  type TranscriptionV1,
} from "@opencut/contracts";
import {
  FakeTranscriptionProvider,
  TRANSCRIPTION_ERROR_CODES,
  TranscriptionError,
  wrapPcm16,
  type TranscriptionProvider,
} from "@opencut/ai-orchestrator";
import { createMediaProcessAdapters } from "@opencut/media-process";
import { FakeClock } from "@opencut/test-fixtures/clock";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createFakeSpawn } from "../../../../packages/media-process/src/testing/fake-spawn.js";
import { createInProcessMediaWorkerLauncher } from "../../../../workers/media-worker/src/testing/in-process-launcher.js";
import { ProjectSnapshotResponseSchema } from "../../../editor-web/src/api/responses.js";
import { startProjectService, type ProjectApi } from "../projects/project-api.js";
import type { LocalServiceHandle } from "../server.js";
import { TRANSCRIPTION_SERVICE_ERROR_CODES } from "./transcription-service.js";

const SAMPLE_RATE = 16_000;
const DURATION_S = 5;

let workspace: string;
let mediaRoot: string;
let dataRoot: string;
let binRoot: string;
let ffmpegPath: string;
let ffprobePath: string;
const running: { handle: LocalServiceHandle; api: ProjectApi }[] = [];

beforeEach(async () => {
  workspace = await realpath(await mkdtemp(join(tmpdir(), "opencut-transcription-")));
  mediaRoot = join(workspace, "media");
  dataRoot = join(workspace, "data");
  binRoot = join(workspace, "bin");
  await Promise.all([mediaRoot, dataRoot, binRoot].map((dir) => mkdir(dir, { recursive: true })));
  ffmpegPath = join(binRoot, process.platform === "win32" ? "ffmpeg.exe" : "ffmpeg");
  ffprobePath = join(binRoot, process.platform === "win32" ? "ffprobe.exe" : "ffprobe");
  for (const path of [ffmpegPath, ffprobePath]) {
    await writeFile(path, "");
    await chmod(path, 0o755);
  }
});

afterEach(async () => {
  await Promise.all(running.splice(0).map(({ handle }) => handle.close()));
  await rm(workspace, { recursive: true, force: true });
});

/** FFprobe reports 5 s lectures; FFmpeg audio extraction writes 5 s of 16 kHz mono PCM. */
function fakeMedia() {
  const fake = createFakeSpawn((child, call) => {
    const lastArg = (call.args.at(-1) ?? "").replace(/^file:/, "");
    if (call.command === ffprobePath) {
      const name = lastArg.split("/").at(-1) ?? "";
      const streams = name.startsWith("silent")
        ? [
            {
              index: 0,
              codec_type: "video",
              codec_name: "h264",
              width: 640,
              height: 360,
              avg_frame_rate: "30/1",
              duration: "5.0",
            },
          ]
        : [
            {
              index: 0,
              codec_type: "audio",
              codec_name: "pcm_s16le",
              sample_rate: "48000",
              channels: 2,
              duration: "5.0",
            },
          ];
      child.stdout.write(
        JSON.stringify({
          streams,
          format: {
            format_name: name.startsWith("silent") ? "mov,mp4,m4a,3gp,3g2,mj2" : "wav",
            duration: "5.0",
          },
        }),
      );
      void child.exit(0);
      return;
    }
    void (async () => {
      await writeFile(
        lastArg,
        wrapPcm16(new Uint8Array(SAMPLE_RATE * DURATION_S * 2), SAMPLE_RATE, 1),
      );
      await child.exit(0);
    })();
  });
  const adapters = createMediaProcessAdapters({
    ffmpegPath,
    ffprobePath,
    environment: { PATH: binRoot },
    spawn: fake.spawn,
  });
  return { adapters, calls: fake.calls };
}

async function launch(providers: readonly TranscriptionProvider[], chunkUs = 2_000_000) {
  const media = fakeMedia();
  const started = await startProjectService(
    { dataRoot },
    {
      assetImport: { media: media.adapters, mediaRoots: [mediaRoot] },
      autosave: { timers: new FakeClock(Date.now()) },
      mediaJobs: {
        launcher: createInProcessMediaWorkerLauncher(media.adapters),
        automaticJobs: false,
        retryBaseDelayMs: 10,
      },
      transcription: { providers, chunkUs, pollIntervalMs: 10 },
    },
  );
  running.push(started);
  return { ...started, media };
}

type Service = Awaited<ReturnType<typeof launch>>;
let keyCounter = 0;

/** Mutations get an Idempotency-Key header; `keyInBody: false` keeps it out of the body. */
async function call(
  service: Service,
  method: "GET" | "POST",
  path: string,
  body?: Record<string, unknown>,
  keyInBody = true,
) {
  keyCounter += 1;
  const envelopeKey = (body?.["envelope"] as { idempotencyKey?: unknown } | undefined)
    ?.idempotencyKey;
  const key =
    typeof body?.["idempotencyKey"] === "string"
      ? body["idempotencyKey"]
      : typeof envelopeKey === "string"
        ? envelopeKey
        : `key-${String(keyCounter)}`;
  const response = await fetch(`${service.handle.origin}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${service.handle.sessionToken}`,
      "Content-Type": "application/json",
      ...(method === "POST" ? { "Idempotency-Key": key } : {}),
    },
    ...(body === undefined
      ? {}
      : {
          body: JSON.stringify({
            schemaVersion: CONTRACT_SCHEMA_VERSION,
            ...(keyInBody ? { idempotencyKey: key } : {}),
            ...body,
          }),
        }),
  });
  return { status: response.status, json: (await response.json()) as unknown };
}

async function lessonProject(service: Service, file = "lesson.wav") {
  const created = await call(
    service,
    "POST",
    "/api/projects",
    {
      name: "Fractions",
      autosaveInactivityMs: 600_000,
    },
    false,
  );
  const projectId = ProjectSnapshotResponseSchema.parse(created.json).snapshot.projectId;
  await writeFile(join(mediaRoot, file), "audio bytes");
  const imported = await call(service, "POST", `/api/projects/${projectId}/assets`, {
    sourceUris: [join(mediaRoot, file)],
  });
  const assetId =
    (imported.json as { accepted: { asset: { id: string } }[] }).accepted[0]?.asset.id ?? "";
  return { projectId, assetId };
}

async function load(service: Service, projectId: string): Promise<ProjectSnapshotV1> {
  return ProjectSnapshotResponseSchema.parse(
    (await call(service, "GET", `/api/projects/${projectId}`)).json,
  ).snapshot;
}

async function transcribe(
  service: Service,
  projectId: string,
  assetId: string,
  providerId: string,
  ranges: { startUs: number; endUs: number }[] = [],
) {
  const consent = TranscriptionConsentResponseV1Schema.parse(
    (
      await call(service, "POST", `/api/projects/${projectId}/transcription-consents`, {
        providerId,
        assetId,
        ranges,
      })
    ).json,
  );
  const started = await call(service, "POST", `/api/projects/${projectId}/transcriptions`, {
    assetId,
    ranges: consent.consent.ranges,
    language: "en",
    consentRecordId: consent.consent.id,
  });
  expect(started.status).toBe(202);
  await service.api.transcription.whenIdle();
  return {
    consent,
    transcription: TranscriptionResponseV1Schema.parse(started.json).transcription,
  };
}

async function finished(service: Service, projectId: string, id: string): Promise<TranscriptionV1> {
  return TranscriptionResponseV1Schema.parse(
    (await call(service, "GET", `/api/projects/${projectId}/transcriptions/${id}`)).json,
  ).transcription;
}

describe("transcription", () => {
  it("transcribes consented ranges into a time-aligned Transcript", async () => {
    const provider = new FakeTranscriptionProvider({ wordsPerChunk: 2 });
    const service = await launch([provider]);
    const { projectId, assetId } = await lessonProject(service);

    const providers = TranscriptionProvidersResponseV1Schema.parse(
      (await call(service, "GET", "/api/transcription/providers")).json,
    );
    expect(providers.providers.map((item) => [item.id, item.location])).toEqual([
      ["fake-local", "local"],
    ]);

    const { consent, transcription } = await transcribe(service, projectId, assetId, "fake-local");
    // An empty range list means the whole asset.
    expect(consent.consent).toMatchObject({
      assetId,
      ranges: [{ startUs: 0, endUs: 5_000_000 }],
      destination: "This computer (test provider)",
      contentCategories: ["audio"],
    });
    // A local provider transfers nothing, so no first-transfer notice is needed.
    expect(consent.firstTransfer).toBe(false);

    const done = await finished(service, projectId, transcription.id);
    expect(done).toMatchObject({
      status: "completed",
      failedRanges: [],
      completedRanges: [
        { startUs: 0, endUs: 2_000_000 },
        { startUs: 2_000_000, endUs: 4_000_000 },
        { startUs: 4_000_000, endUs: 5_000_000 },
      ],
    });
    const snapshot = await load(service, projectId);
    const transcript = snapshot.transcripts[done.transcriptId];
    expect(transcript).toMatchObject({
      assetId,
      language: "en",
      status: "completed",
      failedRanges: [],
    });
    expect(
      transcript?.segments.map((segment) => [segment.text, segment.startUs, segment.endUs]),
    ).toEqual([
      ["today we", 0, 1_800_000],
      ["learn about", 2_000_000, 3_800_000],
      ["fractions and", 4_000_000, 4_900_000],
    ]);
    // Each request carried one chunk of 16 kHz mono audio and the language, nothing else.
    expect(
      provider.requests.map((request) => [
        request.language,
        request.audio.sampleRate,
        request.audio.channels,
        request.audio.bytes.byteLength,
      ]),
    ).toEqual([
      ["en", 16_000, 1, 44 + 64_000],
      ["en", 16_000, 1, 44 + 64_000],
      ["en", 16_000, 1, 44 + 32_000],
    ]);
    // The Timeline is unchanged and audio was extracted once through the job queue.
    expect(
      Object.values(snapshot.variants).flatMap((variant) =>
        variant.tracks.flatMap((track) => track.clips),
      ),
    ).toEqual([]);
    const ffmpegRuns = service.media.calls.filter((item) => item.command === ffmpegPath);
    expect(ffmpegRuns).toHaveLength(1);

    // A second transcription reuses the extracted audio.
    await transcribe(service, projectId, assetId, "fake-local", [{ startUs: 0, endUs: 1_000_000 }]);
    expect(service.media.calls.filter((item) => item.command === ffmpegPath)).toHaveLength(1);
  });

  it("names a remote destination before the first transfer and only once per Project", async () => {
    const provider = new FakeTranscriptionProvider({ id: "remote-asr", location: "remote" });
    const service = await launch([provider]);
    const { projectId, assetId } = await lessonProject(service);
    const first = await transcribe(service, projectId, assetId, "remote-asr", [
      { startUs: 0, endUs: 1_000_000 },
    ]);
    expect(first.consent).toMatchObject({
      firstTransfer: true,
      consent: { destination: "transcribe.example.test" },
    });
    const second = TranscriptionConsentResponseV1Schema.parse(
      (
        await call(service, "POST", `/api/projects/${projectId}/transcription-consents`, {
          providerId: "remote-asr",
          assetId,
          ranges: [],
        })
      ).json,
    );
    expect(second.firstTransfer).toBe(false);
    // Another Project still gets the notice.
    const other = await lessonProject(service, "other.wav");
    const otherConsent = TranscriptionConsentResponseV1Schema.parse(
      (
        await call(service, "POST", `/api/projects/${other.projectId}/transcription-consents`, {
          providerId: "remote-asr",
          assetId: other.assetId,
          ranges: [],
        })
      ).json,
    );
    expect(otherConsent.firstTransfer).toBe(true);
  });

  it("sends nothing without a matching, unused consent", async () => {
    const provider = new FakeTranscriptionProvider();
    const service = await launch([provider]);
    const { projectId, assetId } = await lessonProject(service);
    const base = { assetId, ranges: [{ startUs: 0, endUs: 5_000_000 }], language: "en" };

    const missing = await call(service, "POST", `/api/projects/${projectId}/transcriptions`, {
      ...base,
      consentRecordId: "consent-nope",
    });
    expect([missing.status, (missing.json as { error: { code: string } }).error.code]).toEqual([
      404,
      TRANSCRIPTION_SERVICE_ERROR_CODES.consentNotFound,
    ]);

    const consent = TranscriptionConsentResponseV1Schema.parse(
      (
        await call(service, "POST", `/api/projects/${projectId}/transcription-consents`, {
          providerId: "fake-local",
          assetId,
          ranges: [{ startUs: 0, endUs: 1_000_000 }],
        })
      ).json,
    ).consent;
    const wider = await call(service, "POST", `/api/projects/${projectId}/transcriptions`, {
      ...base,
      consentRecordId: consent.id,
    });
    expect((wider.json as { error: { code: string } }).error.code).toBe(
      TRANSCRIPTION_SERVICE_ERROR_CODES.consentMismatch,
    );
    const language = await call(service, "POST", `/api/projects/${projectId}/transcriptions`, {
      ...base,
      ranges: consent.ranges,
      language: "xx",
      consentRecordId: consent.id,
    });
    expect((language.json as { error: { code: string } }).error.code).toBe(
      TRANSCRIPTION_SERVICE_ERROR_CODES.languageUnsupported,
    );

    const ok = await call(service, "POST", `/api/projects/${projectId}/transcriptions`, {
      ...base,
      ranges: consent.ranges,
      consentRecordId: consent.id,
      idempotencyKey: "start-1",
    });
    expect(ok.status).toBe(202);
    // A retry with the same key is the same transcription, not a second use.
    const retry = await call(service, "POST", `/api/projects/${projectId}/transcriptions`, {
      ...base,
      ranges: consent.ranges,
      consentRecordId: consent.id,
      idempotencyKey: "start-1",
    });
    expect(retry.status).toBe(200);
    await service.api.transcription.whenIdle();
    const reused = await call(service, "POST", `/api/projects/${projectId}/transcriptions`, {
      ...base,
      ranges: consent.ranges,
      consentRecordId: consent.id,
    });
    expect((reused.json as { error: { code: string } }).error.code).toBe(
      TRANSCRIPTION_SERVICE_ERROR_CODES.consentUsed,
    );
    expect(provider.requests).toHaveLength(1);

    const unknown = await call(
      service,
      "POST",
      `/api/projects/${projectId}/transcription-consents`,
      { providerId: "elsewhere", assetId, ranges: [] },
    );
    expect((unknown.json as { error: { code: string } }).error.code).toBe(
      TRANSCRIPTION_SERVICE_ERROR_CODES.providerUnknown,
    );
    const silent = await lessonProject(service, "silent.mp4");
    const noAudio = await call(
      service,
      "POST",
      `/api/projects/${silent.projectId}/transcription-consents`,
      { providerId: "fake-local", assetId: silent.assetId, ranges: [] },
    );
    expect((noAudio.json as { error: { code: string } }).error.code).toBe(
      TRANSCRIPTION_SERVICE_ERROR_CODES.noAudio,
    );
  });

  it("keeps partial results, names failed ranges, and leaves the Project intact", async () => {
    const provider = new FakeTranscriptionProvider({
      wordsPerChunk: 1,
      respond: (index) =>
        index === 1 || index === 2
          ? new TranscriptionError(
              TRANSCRIPTION_ERROR_CODES.providerFailed,
              "upstream said: token abc123",
              true,
            )
          : undefined,
    });
    const service = await launch([provider]);
    const { projectId, assetId } = await lessonProject(service);
    const before = await load(service, projectId);

    const { transcription } = await transcribe(service, projectId, assetId, "fake-local");
    const done = await finished(service, projectId, transcription.id);
    expect(done.status).toBe("partial");
    expect(done.failedRanges).toEqual([
      {
        range: { startUs: 2_000_000, endUs: 4_000_000 },
        code: TRANSCRIPTION_ERROR_CODES.providerFailed,
        message: "The transcription service could not transcribe this part.",
      },
    ]);
    expect(JSON.stringify(done)).not.toContain("abc123");
    const after = await load(service, projectId);
    const transcript = after.transcripts[done.transcriptId];
    expect(transcript).toMatchObject({
      status: "partial",
      failedRanges: [{ startUs: 2_000_000, endUs: 4_000_000 }],
    });
    expect(transcript?.segments.map((segment) => segment.startUs)).toEqual([0, 4_000_000]);
    expect(after.variants).toEqual(before.variants);
    expect(after.assets).toEqual(before.assets);
    expect(after.history).toEqual(before.history);

    // Transcribing the failed range again fills the gap.
    await transcribe(service, projectId, assetId, "fake-local", [
      { startUs: 2_000_000, endUs: 4_000_000 },
    ]);
    const filled = (await load(service, projectId)).transcripts[done.transcriptId];
    expect(filled).toMatchObject({ status: "completed", failedRanges: [] });
    expect(filled?.segments.map((segment) => segment.startUs)).toEqual([0, 2_000_000, 4_000_000]);
    const list = TranscriptionListResponseV1Schema.parse(
      (await call(service, "GET", `/api/projects/${projectId}/transcriptions`)).json,
    );
    expect(list.transcriptions.map((item) => item.status)).toEqual(["partial", "completed"]);
  });

  it("keeps transcripts through undo", async () => {
    const service = await launch([new FakeTranscriptionProvider()]);
    const { projectId, assetId } = await lessonProject(service);
    let snapshot = await load(service, projectId);
    const added = await call(
      service,
      "POST",
      `/api/projects/${projectId}/commands`,
      {
        envelope: {
          id: "add-1",
          idempotencyKey: "add-1",
          expectedRevision: snapshot.revision,
          actor: "creator",
          command: {
            type: "add_clip",
            variantId: snapshot.activeVariantId,
            trackId: "track-audio-1",
            clip: {
              id: "voice",
              assetId,
              timelineStartUs: 0,
              timelineDurationUs: 5_000_000,
              sourceStartUs: 0,
              sourceDurationUs: 5_000_000,
              transform: null,
              gain: 1,
              generatedContent: null,
            },
          },
        },
      },
      false,
    );
    expect(added.status).toBe(200);
    await transcribe(service, projectId, assetId, "fake-local");
    snapshot = await load(service, projectId);
    const undone = await call(service, "POST", `/api/projects/${projectId}/history/undo`, {
      expectedRevision: snapshot.revision,
    });
    expect(undone.status).toBe(200);
    const after = ProjectSnapshotResponseSchema.parse(undone.json).snapshot;
    expect(Object.values(after.variants)[0]?.tracks.flatMap((track) => track.clips)).toEqual([]);
    expect(Object.values(after.transcripts)).toHaveLength(1);
  });

  it("records ranges cut off by a crash as interrupted after restart", async () => {
    let release: () => void = () => undefined;
    const hanging = new FakeTranscriptionProvider({
      wordsPerChunk: 1,
      respond: (index) =>
        index === 1 ? new Promise((resolve) => (release = () => resolve(undefined))) : undefined,
    });
    const first = await launch([hanging]);
    const { projectId, assetId } = await lessonProject(first);
    const consent = TranscriptionConsentResponseV1Schema.parse(
      (
        await call(first, "POST", `/api/projects/${projectId}/transcription-consents`, {
          providerId: "fake-local",
          assetId,
          ranges: [],
        })
      ).json,
    ).consent;
    const started = await call(first, "POST", `/api/projects/${projectId}/transcriptions`, {
      assetId,
      ranges: consent.ranges,
      language: "en",
      consentRecordId: consent.id,
    });
    const id = TranscriptionResponseV1Schema.parse(started.json).transcription.id;
    for (let attempt = 0; attempt < 200 && hanging.requests.length < 2; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(hanging.requests).toHaveLength(2);

    // Crash: stop serving and close the database without shutdown hooks.
    running.splice(running.indexOf(first), 1);
    first.handle.httpServer.closeAllConnections();
    await new Promise<void>((resolve) => first.handle.httpServer.close(() => resolve()));
    first.handle.storage.database.close();
    release();

    const second = await launch([new FakeTranscriptionProvider()]);
    const recovered = await finished(second, projectId, id);
    expect(recovered.status).toBe("partial");
    expect(recovered.completedRanges).toEqual([{ startUs: 0, endUs: 2_000_000 }]);
    expect(recovered.failedRanges.map((item) => [item.range.startUs, item.code])).toEqual([
      [2_000_000, TRANSCRIPTION_ERROR_CODES.interrupted],
      [4_000_000, TRANSCRIPTION_ERROR_CODES.interrupted],
    ]);
    const transcript = (await load(second, projectId)).transcripts[recovered.transcriptId];
    expect(transcript).toMatchObject({ status: "partial" });
    expect(transcript?.segments).toHaveLength(1);
    expect(transcript?.failedRanges).toEqual([{ startUs: 2_000_000, endUs: 5_000_000 }]);
  });
});
