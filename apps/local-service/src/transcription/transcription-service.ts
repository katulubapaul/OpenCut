import { createHash, randomUUID } from "node:crypto";
import { open } from "node:fs/promises";

import {
  CONTRACT_SCHEMA_VERSION,
  TranscriptionConsentV1Schema,
  TranscriptionV1Schema,
  createEmptyTranscriptV1,
  type CreateTranscriptionConsentRequestV1,
  type CreateTranscriptionRequestV1,
  type MediaJobV1,
  type TimeRange,
  type TranscriptV1,
  type TranscriptionConsentResponseV1,
  type TranscriptionConsentV1,
  type TranscriptionProviderInfoV1,
  type TranscriptionV1,
} from "@opencut/contracts";
import {
  chunkRanges,
  failureMessage,
  normalizeRanges,
  parseWavHeader,
  rangesEqual,
  runTranscription,
  sampleByteRange,
  TRANSCRIPTION_ERROR_CODES,
  wrapPcm16,
  type TranscriptionAudioChunk,
  type TranscriptionProvider,
} from "@opencut/ai-orchestrator";
import type { ProjectStoreDatabase } from "@opencut/project-store/database";
import { OutboxRepository } from "@opencut/project-store/repository";
import { runInTransaction } from "@opencut/project-store/transaction";
import {
  TranscriptionRepository,
  type TranscriptionRecordRow,
} from "@opencut/project-store/transcriptions";

import { SERVICE_ERROR_CODES, ServiceError } from "../errors.js";
import type { MediaJobService } from "../media-jobs/media-job-service.js";
import { projectDirectoryPathsFor, resolvePathWithinRoots } from "../paths.js";
import type { OutboxPublisher } from "../projects/event-publisher.js";
import { appendProjectEvents } from "../projects/project-events.js";
import type { ProjectService } from "../projects/project-service.js";
import type { LocalServiceLogger } from "../server.js";

/*
 * Transcription (Requirements 3.1, 3.6, 10.1, 10.2).
 *
 * 1. The editor asks for a consent record naming the provider, its destination, the
 *    content categories, the asset, and the source ranges. The response says whether this
 *    is the first transfer of this Project's content to that provider, so the editor can
 *    show the destination before anything is sent.
 * 2. The editor starts a transcription with that consent. A consent authorizes exactly
 *    one transcription of exactly the consented asset and ranges.
 * 3. The service extracts mono 16 kHz audio through the media job queue, cuts it into
 *    chunks inside the consented ranges, and sends each chunk with only the language.
 *    After every chunk the merged Transcript is stored on the Project, so partial
 *    results survive a failure; failed chunks are recorded as failed ranges.
 *
 * Nothing is sent without a consent, and only providers registered with the service can
 * be used. Transcripts are stored outside the Edit History and never change Clips.
 */

export const TRANSCRIPTION_SERVICE_ERROR_CODES = {
  providerUnknown: "TRANSCRIPTION_PROVIDER_UNKNOWN",
  assetUnavailable: "TRANSCRIPTION_ASSET_UNAVAILABLE",
  noAudio: "TRANSCRIPTION_NO_AUDIO",
  consentNotFound: "TRANSCRIPTION_CONSENT_NOT_FOUND",
  consentUsed: "TRANSCRIPTION_CONSENT_USED",
  consentMismatch: "TRANSCRIPTION_CONSENT_MISMATCH",
  languageUnsupported: "TRANSCRIPTION_LANGUAGE_UNSUPPORTED",
  alreadyRunning: "TRANSCRIPTION_ALREADY_RUNNING",
  notFound: "TRANSCRIPTION_NOT_FOUND",
  audioExtractionUnavailable: "TRANSCRIPTION_AUDIO_EXTRACTION_UNAVAILABLE",
  audioExtractionFailed: "TRANSCRIPTION_AUDIO_EXTRACTION_FAILED",
} as const;

/** Audio is sent in chunks of at most this length. */
export const TRANSCRIPTION_CHUNK_US = 30_000_000;

export interface TranscriptionTimers {
  setTimeout(callback: () => void, delayMs: number): unknown;
  clearTimer(handle: unknown): void;
}

const systemTimers: TranscriptionTimers = {
  setTimeout: (callback, delayMs) => setTimeout(callback, delayMs).unref(),
  clearTimer: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

export interface TranscriptionServiceOptions {
  readonly storage: ProjectStoreDatabase;
  readonly publisher: OutboxPublisher;
  readonly projects: ProjectService;
  readonly mediaJobs: MediaJobService | undefined;
  readonly providers: readonly TranscriptionProvider[];
  readonly chunkUs?: number;
  readonly providerTimeoutMs?: number;
  /** How often to check on the audio extraction job. Defaults to 250 ms. */
  readonly pollIntervalMs?: number;
  readonly timers?: TranscriptionTimers;
  readonly now?: () => Date;
  readonly createId?: () => string;
  readonly logger?: LocalServiceLogger;
}

function idFromKey(prefix: string, projectId: string, key: string): string {
  return `${prefix}-${createHash("sha256").update(`${projectId}\u0000${key}`).digest("hex").slice(0, 32)}`;
}

function transcriptIdFor(assetId: string): string {
  return `transcript-${createHash("sha256").update(assetId).digest("hex").slice(0, 24)}`;
}

export class TranscriptionService {
  readonly #storage: ProjectStoreDatabase;
  readonly #repository: TranscriptionRepository;
  readonly #outbox: OutboxRepository;
  readonly #publisher: OutboxPublisher;
  readonly #projects: ProjectService;
  readonly #mediaJobs: MediaJobService | undefined;
  readonly #providers: Map<string, TranscriptionProvider>;
  readonly #chunkUs: number;
  readonly #providerTimeoutMs: number | undefined;
  readonly #pollIntervalMs: number;
  readonly #timers: TranscriptionTimers;
  readonly #now: () => Date;
  readonly #createId: () => string;
  readonly #logger: LocalServiceLogger | undefined;
  readonly #running = new Map<string, { controller: AbortController; done: Promise<void> }>();
  #closing = false;

  public constructor(options: TranscriptionServiceOptions) {
    this.#storage = options.storage;
    this.#repository = new TranscriptionRepository(options.storage.database);
    this.#outbox = new OutboxRepository(options.storage.database);
    this.#publisher = options.publisher;
    this.#projects = options.projects;
    this.#mediaJobs = options.mediaJobs;
    this.#providers = new Map(options.providers.map((provider) => [provider.info.id, provider]));
    this.#chunkUs = options.chunkUs ?? TRANSCRIPTION_CHUNK_US;
    this.#providerTimeoutMs = options.providerTimeoutMs;
    this.#pollIntervalMs = options.pollIntervalMs ?? 250;
    this.#timers = options.timers ?? systemTimers;
    this.#now = options.now ?? (() => new Date());
    this.#createId = options.createId ?? randomUUID;
    this.#logger = options.logger;
  }

  public listProviders(): TranscriptionProviderInfoV1[] {
    return [...this.#providers.values()].map((provider) => structuredClone(provider.info));
  }

  /** Marks transcriptions left running by an unexpected exit as interrupted. */
  public start(): void {
    for (const row of this.#repository.listActive()) {
      try {
        this.#interrupt(this.#parse(row), "OpenCut stopped unexpectedly.");
      } catch (error) {
        this.#logger?.error("An interrupted transcription could not be recovered", {
          errorName: error instanceof Error ? error.name : "unknown",
        });
      }
    }
  }

  /** Stops running transcriptions and records the unfinished ranges as interrupted. */
  public async close(): Promise<void> {
    this.#closing = true;
    const running = [...this.#running.values()];
    for (const entry of running) entry.controller.abort();
    await Promise.allSettled(running.map((entry) => entry.done));
  }

  public createConsent(
    projectId: string,
    body: CreateTranscriptionConsentRequestV1,
  ): { status: number; body: TranscriptionConsentResponseV1; replayed: boolean } {
    const consentId = idFromKey("consent", projectId, body.idempotencyKey);
    const existing = this.#repository.getConsent(projectId, consentId);
    if (existing !== undefined) {
      const consent = TranscriptionConsentV1Schema.parse(JSON.parse(existing.consentJson));
      if (consent.assetId !== body.assetId || consent.providerId !== body.providerId) {
        throw new ServiceError(
          422,
          SERVICE_ERROR_CODES.idempotencyKeyConflict,
          "This idempotency key was already used for a different consent.",
        );
      }
      return {
        status: 200,
        body: { consent, firstTransfer: this.#isFirstTransfer(projectId, consent.providerId) },
        replayed: true,
      };
    }
    const provider = this.#requireProvider(body.providerId);
    const asset = this.#requireAudioAsset(projectId, body.assetId);
    const ranges = normalizeRanges(
      body.ranges.length === 0 ? [{ startUs: 0, endUs: asset.durationUs }] : body.ranges,
      asset.durationUs,
    );
    if (ranges.length === 0) {
      throw new ServiceError(
        422,
        SERVICE_ERROR_CODES.invalidRequest,
        "The ranges to transcribe are outside the media.",
      );
    }
    const consent: TranscriptionConsentV1 = {
      id: consentId,
      projectId,
      providerId: provider.info.id,
      destination: provider.info.destination,
      contentCategories: [...provider.info.contentCategories],
      assetId: body.assetId,
      ranges,
      createdAt: this.#timestamp(),
      usedByTranscriptionId: null,
    };
    this.#repository.insertConsent(
      { consentId, projectId, consentJson: JSON.stringify(consent), usedByTranscriptionId: null },
      consent.createdAt,
    );
    return {
      status: 201,
      body: { consent, firstTransfer: this.#isFirstTransfer(projectId, provider.info.id) },
      replayed: false,
    };
  }

  public create(
    projectId: string,
    body: CreateTranscriptionRequestV1,
  ): { status: number; body: { transcription: TranscriptionV1 }; replayed: boolean } {
    this.#assertOpen();
    const transcriptionId = idFromKey("transcription", projectId, body.idempotencyKey);
    const replay = this.#repository.getTranscription(projectId, transcriptionId);
    if (replay !== undefined) {
      return { status: 200, body: { transcription: this.#parse(replay) }, replayed: true };
    }
    const row = this.#repository.getConsent(projectId, body.consentRecordId);
    if (row === undefined) {
      throw new ServiceError(
        404,
        TRANSCRIPTION_SERVICE_ERROR_CODES.consentNotFound,
        "The consent for this transcription does not exist. Review what will be sent and try again.",
      );
    }
    const consent = TranscriptionConsentV1Schema.parse(JSON.parse(row.consentJson));
    if (row.usedByTranscriptionId !== null) {
      throw new ServiceError(
        409,
        TRANSCRIPTION_SERVICE_ERROR_CODES.consentUsed,
        "This consent was already used. Each transcription needs its own approval.",
      );
    }
    if (consent.assetId !== body.assetId || !rangesEqual(consent.ranges, body.ranges)) {
      throw new ServiceError(
        422,
        TRANSCRIPTION_SERVICE_ERROR_CODES.consentMismatch,
        "The request does not match what was approved. Nothing was sent.",
      );
    }
    const provider = this.#requireProvider(consent.providerId);
    if (!provider.info.languages.includes(body.language)) {
      throw new ServiceError(
        422,
        TRANSCRIPTION_SERVICE_ERROR_CODES.languageUnsupported,
        `${provider.info.name} does not support the language "${body.language}".`,
      );
    }
    this.#requireAudioAsset(projectId, body.assetId);
    if (this.#repository.hasActiveForAsset(projectId, body.assetId)) {
      throw new ServiceError(
        409,
        TRANSCRIPTION_SERVICE_ERROR_CODES.alreadyRunning,
        "This media is already being transcribed.",
      );
    }
    const at = this.#timestamp();
    const transcription: TranscriptionV1 = {
      schemaVersion: CONTRACT_SCHEMA_VERSION,
      id: transcriptionId,
      projectId,
      assetId: body.assetId,
      transcriptId: transcriptIdFor(body.assetId),
      providerId: provider.info.id,
      consentRecordId: consent.id,
      language: body.language,
      status: "queued",
      ranges: consent.ranges,
      completedRanges: [],
      failedRanges: [],
      errorCode: null,
      errorMessage: null,
      createdAt: at,
      updatedAt: at,
    };
    this.#transaction(() => {
      if (
        !this.#repository.useConsent(
          consent.id,
          transcriptionId,
          JSON.stringify({ ...consent, usedByTranscriptionId: transcriptionId }),
        )
      ) {
        throw new ServiceError(
          409,
          TRANSCRIPTION_SERVICE_ERROR_CODES.consentUsed,
          "This consent was already used. Each transcription needs its own approval.",
        );
      }
      this.#repository.insertTranscription(this.#row(transcription));
      this.#appendEvent(transcription);
    });
    this.#launch(transcription, provider);
    return { status: 202, body: { transcription }, replayed: false };
  }

  public list(projectId: string): TranscriptionV1[] {
    this.#projects.loadProject(projectId);
    return this.#repository.listTranscriptions(projectId).map((row) => this.#parse(row));
  }

  public get(projectId: string, transcriptionId: string): TranscriptionV1 {
    const row = this.#repository.getTranscription(projectId, transcriptionId);
    if (row === undefined) {
      throw new ServiceError(
        404,
        TRANSCRIPTION_SERVICE_ERROR_CODES.notFound,
        "The transcription does not exist.",
      );
    }
    return this.#parse(row);
  }

  /** Resolves when every running transcription has finished. For tests and shutdown. */
  public async whenIdle(): Promise<void> {
    while (this.#running.size > 0)
      await Promise.allSettled([...this.#running.values()].map((entry) => entry.done));
  }

  // Running --------------------------------------------------------------------------

  #launch(initial: TranscriptionV1, provider: TranscriptionProvider): void {
    const controller = new AbortController();
    const done = this.#run(initial, provider, controller.signal)
      .catch((error: unknown) => {
        this.#logger?.error("A transcription failed unexpectedly", {
          errorName: error instanceof Error ? error.name : "unknown",
        });
      })
      .finally(() => this.#running.delete(initial.id));
    this.#running.set(initial.id, { controller, done });
  }

  async #run(
    initial: TranscriptionV1,
    provider: TranscriptionProvider,
    signal: AbortSignal,
  ): Promise<void> {
    let transcription = this.#update(initial, { status: "extracting_audio" });
    let audioPath: string;
    try {
      audioPath = await this.#extractAudio(transcription, signal);
    } catch (error) {
      const code =
        error instanceof ServiceError
          ? error.code
          : TRANSCRIPTION_SERVICE_ERROR_CODES.audioExtractionFailed;
      const message =
        error instanceof ServiceError
          ? error.message
          : "The audio could not be prepared for transcription.";
      if (signal.aborted) {
        this.#interrupt(transcription, "OpenCut was closing.");
        return;
      }
      this.#finish(transcription, null, { errorCode: code, errorMessage: message });
      return;
    }

    const snapshot = this.#projects.loadProject(transcription.projectId);
    const base =
      snapshot.transcripts[transcription.transcriptId] ??
      createEmptyTranscriptV1(
        transcription.transcriptId,
        transcription.assetId,
        transcription.language,
      );

    if (provider.info.location === "remote") {
      this.#transaction(() =>
        this.#repository.recordTransfer(
          transcription.projectId,
          provider.info.id,
          this.#timestamp(),
        ),
      );
    }
    transcription = this.#update(transcription, { status: "transcribing" });

    const result = await runTranscription({
      provider,
      language: transcription.language,
      chunks: chunkRanges(transcription.ranges, this.#chunkUs),
      readChunk: (range) => readWavChunk(audioPath, range),
      base,
      signal,
      ...(this.#providerTimeoutMs === undefined ? {} : { timeoutMs: this.#providerTimeoutMs }),
      onChunk: (update) => {
        // Each chunk's result is stored at once, together with the operation's progress.
        this.#projects.updateTranscript(transcription.projectId, update.transcript, () => {
          transcription = this.#write(transcription, {
            completedRanges: [...update.completedRanges],
            failedRanges: [...update.failedRanges],
          });
        });
        this.#publisher.drain();
      },
    });
    if (signal.aborted && this.#closing) {
      this.#interrupt(transcription, "OpenCut was closing.", result.transcript);
      return;
    }
    this.#finish(transcription, result.transcript, {
      completedRanges: [...result.completedRanges],
      failedRanges: [...result.failedRanges],
    });
  }

  /** Path of extracted audio for the asset, reusing a completed extraction. */
  async #extractAudio(transcription: TranscriptionV1, signal: AbortSignal): Promise<string> {
    const mediaJobs = this.#mediaJobs;
    if (mediaJobs === undefined) {
      throw new ServiceError(
        503,
        TRANSCRIPTION_SERVICE_ERROR_CODES.audioExtractionUnavailable,
        "Audio extraction is not available, so the media cannot be transcribed.",
      );
    }
    const { projectId, assetId } = transcription;
    const { temporaryRoot } = projectDirectoryPathsFor(this.#storage.paths, projectId);
    const usable = async (job: MediaJobV1 | undefined): Promise<string | null> => {
      if (job?.status !== "completed" || job.output === null) return null;
      try {
        const path = await resolvePathWithinRoots([temporaryRoot], job.output.uri);
        const handle = await open(path, "r");
        await handle.close();
        return path;
      } catch {
        return null;
      }
    };
    const jobs = mediaJobs
      .list(projectId, assetId)
      .filter((job) => job.operation === "audio_extraction");
    const reusable = await usable([...jobs].reverse().find((job) => job.status === "completed"));
    if (reusable !== null) return reusable;

    let job = mediaJobs.enqueue(projectId, assetId, "audio_extraction");
    for (;;) {
      if (signal.aborted)
        throw new ServiceError(
          503,
          TRANSCRIPTION_ERROR_CODES.interrupted,
          "Transcription stopped because OpenCut was closing.",
        );
      if (job.status === "completed") {
        const path = await usable(job);
        if (path !== null) return path;
        throw new ServiceError(
          500,
          TRANSCRIPTION_SERVICE_ERROR_CODES.audioExtractionFailed,
          "The extracted audio could not be read.",
        );
      }
      if (job.status === "failed" || job.status === "cancelled") {
        throw new ServiceError(
          500,
          TRANSCRIPTION_SERVICE_ERROR_CODES.audioExtractionFailed,
          job.errorMessage ?? "The audio could not be prepared for transcription.",
        );
      }
      await new Promise<void>((resolve) => {
        const handle = this.#timers.setTimeout(resolve, this.#pollIntervalMs);
        signal.addEventListener(
          "abort",
          () => {
            this.#timers.clearTimer(handle);
            resolve();
          },
          { once: true },
        );
      });
      job = mediaJobs.list(projectId, assetId).find((candidate) => candidate.id === job.id) ?? job;
    }
  }

  #finish(
    transcription: TranscriptionV1,
    transcript: TranscriptV1 | null,
    changes: Partial<TranscriptionV1>,
  ): void {
    const failedRanges = changes.failedRanges ?? transcription.failedRanges;
    const completedRanges = changes.completedRanges ?? transcription.completedRanges;
    const status: TranscriptionV1["status"] =
      changes.errorCode !== undefined && changes.errorCode !== null
        ? "failed"
        : failedRanges.length === 0
          ? "completed"
          : completedRanges.length === 0
            ? "failed"
            : "partial";
    const failedAll =
      changes.errorCode !== undefined && changes.errorCode !== null
        ? transcription.ranges.map((range) => ({
            range,
            code: changes.errorCode ?? "",
            message: changes.errorMessage ?? failureMessage(""),
          }))
        : failedRanges;
    const finalChanges: Partial<TranscriptionV1> = {
      ...changes,
      status,
      failedRanges: failedAll,
      completedRanges,
    };
    const stored =
      transcript ??
      this.#failedTranscript(
        transcription,
        failedAll.map((item) => item.range),
      );
    this.#projects.updateTranscript(transcription.projectId, stored, () => {
      this.#write(transcription, finalChanges);
    });
    this.#publisher.drain();
  }

  /** Records the ranges not yet transcribed as interrupted, keeping partial results. */
  #interrupt(transcription: TranscriptionV1, reason: string, transcript?: TranscriptV1): void {
    const done = new Set(
      [
        ...transcription.completedRanges,
        ...transcription.failedRanges.map((item) => item.range),
      ].map((range) => `${String(range.startUs)}-${String(range.endUs)}`),
    );
    const remaining = chunkRanges(transcription.ranges, this.#chunkUs).filter(
      (range) => !done.has(`${String(range.startUs)}-${String(range.endUs)}`),
    );
    const failedRanges = [
      ...transcription.failedRanges,
      ...remaining.map((range) => ({
        range,
        code: TRANSCRIPTION_ERROR_CODES.interrupted,
        message: `Transcription stopped before this part because ${reason.charAt(0).toLowerCase()}${reason.slice(1)}`,
      })),
    ];
    const status = transcription.completedRanges.length === 0 ? "failed" : "partial";
    let current: TranscriptV1 | undefined = transcript;
    try {
      current ??= this.#projects.loadProject(transcription.projectId).transcripts[
        transcription.transcriptId
      ];
    } catch {
      current = undefined;
    }
    const stored: TranscriptV1 =
      current === undefined
        ? this.#failedTranscript(
            transcription,
            failedRanges.map((item) => item.range),
          )
        : {
            ...current,
            status: status === "failed" && current.segments.length > 0 ? "partial" : status,
            failedRanges: normalizeRanges(
              [...current.failedRanges, ...failedRanges.map((item) => item.range)],
              Number.MAX_SAFE_INTEGER,
            ),
          };
    this.#projects.updateTranscript(transcription.projectId, stored, () => {
      this.#write(transcription, { status, failedRanges });
    });
    this.#publisher.drain();
  }

  #failedTranscript(transcription: TranscriptionV1, failed: readonly TimeRange[]): TranscriptV1 {
    const snapshot = this.#projects.loadProject(transcription.projectId);
    const existing = snapshot.transcripts[transcription.transcriptId];
    const base =
      existing ??
      createEmptyTranscriptV1(
        transcription.transcriptId,
        transcription.assetId,
        transcription.language,
      );
    return {
      ...base,
      status: base.segments.length > 0 ? "partial" : "failed",
      failedRanges: normalizeRanges([...base.failedRanges, ...failed], Number.MAX_SAFE_INTEGER),
    };
  }

  // Persistence ----------------------------------------------------------------------

  #update(transcription: TranscriptionV1, changes: Partial<TranscriptionV1>): TranscriptionV1 {
    return this.#transaction(() => this.#write(transcription, changes));
  }

  /** Writes inside the caller's transaction. */
  #write(transcription: TranscriptionV1, changes: Partial<TranscriptionV1>): TranscriptionV1 {
    const next = TranscriptionV1Schema.parse({
      ...transcription,
      ...changes,
      updatedAt: this.#timestamp(),
    });
    this.#repository.updateTranscription(this.#row(next));
    this.#appendEvent(next);
    return next;
  }

  #row(transcription: TranscriptionV1): TranscriptionRecordRow {
    return {
      transcriptionId: transcription.id,
      projectId: transcription.projectId,
      status: transcription.status,
      transcriptionJson: JSON.stringify(transcription),
      createdAt: transcription.createdAt,
      updatedAt: transcription.updatedAt,
    };
  }

  #parse(row: TranscriptionRecordRow): TranscriptionV1 {
    return TranscriptionV1Schema.parse(JSON.parse(row.transcriptionJson));
  }

  #appendEvent(transcription: TranscriptionV1): void {
    appendProjectEvents(
      this.#outbox,
      this.#createId,
      transcription.projectId,
      transcription.updatedAt,
      [{ type: "transcription.changed", payload: transcription }],
    );
  }

  #transaction<T>(work: () => T): T {
    const result = runInTransaction(this.#storage.database, work);
    this.#publisher.drain();
    return result;
  }

  #isFirstTransfer(projectId: string, providerId: string): boolean {
    const provider = this.#providers.get(providerId);
    return (
      provider?.info.location === "remote" &&
      !this.#repository.hasTransferred(projectId, providerId)
    );
  }

  #requireProvider(providerId: string): TranscriptionProvider {
    const provider = this.#providers.get(providerId);
    if (provider === undefined) {
      throw new ServiceError(
        422,
        TRANSCRIPTION_SERVICE_ERROR_CODES.providerUnknown,
        "That transcription service is not configured.",
      );
    }
    return provider;
  }

  #requireAudioAsset(projectId: string, assetId: string): { durationUs: number } {
    const asset = this.#projects.loadProject(projectId).assets[assetId];
    if (asset === undefined || asset.availability !== "available") {
      throw new ServiceError(
        409,
        TRANSCRIPTION_SERVICE_ERROR_CODES.assetUnavailable,
        "The media is missing or unavailable, so it cannot be transcribed.",
      );
    }
    if (
      asset.kind === "image" ||
      asset.kind === "document" ||
      !asset.probe.streams.some((stream) => stream.kind === "audio")
    ) {
      throw new ServiceError(
        422,
        TRANSCRIPTION_SERVICE_ERROR_CODES.noAudio,
        "This media has no audio to transcribe.",
      );
    }
    return { durationUs: asset.probe.durationUs };
  }

  #assertOpen(): void {
    if (this.#closing) {
      throw new ServiceError(
        503,
        SERVICE_ERROR_CODES.serviceShuttingDown,
        "The local service is shutting down.",
      );
    }
  }

  #timestamp(): string {
    return this.#now().toISOString();
  }
}

/** Reads one chunk of 16-bit PCM from a WAV file as a complete WAV file. */
export async function readWavChunk(
  path: string,
  range: TimeRange,
): Promise<TranscriptionAudioChunk> {
  const handle = await open(path, "r");
  try {
    const { size } = await handle.stat();
    const header = new Uint8Array(Math.min(size, 4_096));
    await handle.read(header, 0, header.byteLength, 0);
    const layout = parseWavHeader(header, size);
    const { start, length } = sampleByteRange(layout, range.startUs, range.endUs);
    const samples = new Uint8Array(length);
    if (length > 0) await handle.read(samples, 0, length, start);
    return {
      range,
      mimeType: "audio/wav",
      sampleRate: layout.sampleRate,
      channels: layout.channels,
      bytes: wrapPcm16(samples, layout.sampleRate, layout.channels),
    };
  } finally {
    await handle.close();
  }
}
