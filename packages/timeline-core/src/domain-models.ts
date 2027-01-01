import { safeZonePresetFor } from "@opencut/contracts";
import { trackOverlayIssues, transitionDurationIssues } from "./overlay-invariants.js";
import {
  ClipV1Schema,
  ProjectSnapshotV1Schema,
  SourceAssetV1Schema,
  TimeRangeSchema,
  TimelineVariantV1Schema,
  TrackV1Schema,
  type ClipV1,
  type ProjectSnapshotV1,
  type SourceAssetV1,
  type TimeRange,
  type TimelineVariantV1,
  type TrackV1,
} from "@opencut/contracts";

export type TimeUs = number;

export type DeepReadonly<T> = T extends (...arguments_: never[]) => unknown
  ? T
  : T extends readonly (infer Item)[]
    ? readonly DeepReadonly<Item>[]
    : T extends object
      ? { readonly [Key in keyof T]: DeepReadonly<T[Key]> }
      : T;

export type ImmutableTimeRange = DeepReadonly<TimeRange>;
export type ImmutableSourceAsset = DeepReadonly<SourceAssetV1>;
export type ImmutableClip = DeepReadonly<ClipV1>;
export type ImmutableTrack = DeepReadonly<TrackV1>;
export type ImmutableTimelineVariant = DeepReadonly<TimelineVariantV1>;
export type ImmutableProject = DeepReadonly<ProjectSnapshotV1>;

export interface DomainValidationIssue {
  readonly code: "schema" | "invariant";
  readonly path: readonly (string | number)[];
  readonly message: string;
}

export type DomainValidationResult<T> =
  | { readonly success: true; readonly value: T }
  | { readonly success: false; readonly issues: readonly DomainValidationIssue[] };

export class DomainValidationError extends Error {
  public readonly issues: readonly DomainValidationIssue[];

  public constructor(entityName: string, issues: readonly DomainValidationIssue[]) {
    super(`${entityName} violates domain invariants: ${issues.map(formatIssue).join("; ")}`);
    this.name = "DomainValidationError";
    this.issues = Object.freeze([...issues]);
  }
}

interface SchemaIssue {
  readonly path: readonly (string | number)[];
  readonly message: string;
}

interface RuntimeSchema<T> {
  safeParse(
    input: unknown,
  ):
    | { readonly success: true; readonly data: T }
    | { readonly success: false; readonly error: { readonly issues: readonly SchemaIssue[] } };
}

function formatIssue(issue: DomainValidationIssue): string {
  const path = issue.path.length === 0 ? "<root>" : issue.path.join(".");
  return `${path}: ${issue.message}`;
}

function freezeRecursively<T>(value: T, seen = new WeakSet<object>()): DeepReadonly<T> {
  if (value === null || typeof value !== "object") return value as DeepReadonly<T>;
  if (seen.has(value)) return value as DeepReadonly<T>;

  seen.add(value);
  for (const key of Reflect.ownKeys(value)) {
    freezeRecursively(Reflect.get(value, key), seen);
  }
  return Object.freeze(value) as DeepReadonly<T>;
}

function schemaIssues(issues: readonly SchemaIssue[]): DomainValidationIssue[] {
  return issues.map((issue) => ({
    code: "schema",
    path: [...issue.path],
    message: issue.message,
  }));
}

function invariant(
  issues: DomainValidationIssue[],
  path: readonly (string | number)[],
  message: string,
): void {
  issues.push({ code: "invariant", path: [...path], message });
}

function parseSchema<T>(
  entityName: string,
  schema: RuntimeSchema<T>,
  input: unknown,
  validate: (value: T, issues: DomainValidationIssue[]) => void,
): DeepReadonly<T> {
  const parsed = schema.safeParse(input);
  if (!parsed.success)
    throw new DomainValidationError(entityName, schemaIssues(parsed.error.issues));

  const issues: DomainValidationIssue[] = [];
  validate(parsed.data, issues);
  if (issues.length > 0) throw new DomainValidationError(entityName, issues);
  return freezeRecursively(parsed.data);
}

function safeIntervalEnd(
  startUs: number,
  durationUs: number,
  path: readonly (string | number)[],
  issues: DomainValidationIssue[],
): number | null {
  const endUs = startUs + durationUs;
  if (!Number.isSafeInteger(endUs)) {
    invariant(issues, path, "Interval end must be a safe integer number of microseconds");
    return null;
  }
  return endUs;
}

function validateClipIntervals(
  clip: ClipV1,
  path: readonly (string | number)[],
  issues: DomainValidationIssue[],
): void {
  safeIntervalEnd(
    clip.timelineStartUs,
    clip.timelineDurationUs,
    [...path, "timelineDurationUs"],
    issues,
  );
  safeIntervalEnd(clip.sourceStartUs, clip.sourceDurationUs, [...path, "sourceDurationUs"], issues);

  if ((clip.assetId === null) === (clip.generatedContent === null)) {
    invariant(
      issues,
      path,
      "A Clip must reference exactly one content source: a Source Asset or generated content",
    );
  }
}

function validateTrackInvariants(
  track: TrackV1,
  path: readonly (string | number)[],
  issues: DomainValidationIssue[],
): void {
  for (const [issuePath, message] of trackOverlayIssues(track)) {
    invariant(issues, [...path, ...issuePath], message);
  }
  const clipIds = new Set<string>();
  track.clips.forEach((clip, index) => {
    const clipPath = [...path, "clips", index];
    validateClipIntervals(clip, clipPath, issues);
    if (clipIds.has(clip.id)) {
      invariant(issues, [...clipPath, "id"], `Duplicate Clip id ${clip.id}`);
    }
    clipIds.add(clip.id);

    if (clip.generatedContent?.type === "caption" && track.kind !== "caption") {
      invariant(issues, clipPath, "Caption content must be placed on a caption Track");
    }
    if (
      clip.generatedContent !== null &&
      clip.generatedContent.type !== "caption" &&
      track.kind !== "graphic"
    ) {
      invariant(issues, clipPath, "Generated visual content must be placed on a graphic Track");
    }
  });
}

function validateVariantInvariants(
  variant: TimelineVariantV1,
  path: readonly (string | number)[],
  issues: DomainValidationIssue[],
): void {
  if (variant.derivedFromVariantId === variant.id) {
    invariant(
      issues,
      [...path, "derivedFromVariantId"],
      "A Timeline variant cannot derive from itself",
    );
  }

  const expectedSafeZone = safeZonePresetFor(variant.aspectRatio);
  if (variant.safeZonePreset !== expectedSafeZone) {
    invariant(
      issues,
      [...path, "safeZonePreset"],
      `${variant.aspectRatio} variants must use the ${expectedSafeZone} Safe Zone preset`,
    );
  }

  const trackIds = new Set<string>();
  let requiredDurationUs = 0;
  variant.tracks.forEach((track, trackIndex) => {
    const trackPath = [...path, "tracks", trackIndex];
    validateTrackInvariants(track, trackPath, issues);
    if (trackIds.has(track.id)) {
      invariant(issues, [...trackPath, "id"], `Duplicate Track id ${track.id}`);
    }
    trackIds.add(track.id);

    for (const clip of track.clips) {
      const clipEndUs = clip.timelineStartUs + clip.timelineDurationUs;
      if (Number.isSafeInteger(clipEndUs))
        requiredDurationUs = Math.max(requiredDurationUs, clipEndUs);
    }
  });

  if (variant.durationUs < requiredDurationUs) {
    invariant(
      issues,
      [...path, "durationUs"],
      "Timeline variant duration must contain every Clip interval",
    );
  }
}

function validateAssetCompatibility(
  track: TrackV1,
  clip: ClipV1,
  asset: SourceAssetV1,
  path: readonly (string | number)[],
  issues: DomainValidationIssue[],
): void {
  const compatible =
    (track.kind === "video" && (asset.kind === "video" || asset.kind === "image")) ||
    (track.kind === "audio" && (asset.kind === "audio" || asset.kind === "video")) ||
    (track.kind === "graphic" && asset.kind === "image");

  if (!compatible) {
    invariant(
      issues,
      path,
      `${asset.kind} Source Asset ${asset.id} is not compatible with a ${track.kind} Track`,
    );
  }

  const sourceEndUs = clip.sourceStartUs + clip.sourceDurationUs;
  // A still picture can be held for any length (see validateClipForTrack).
  if (
    Number.isSafeInteger(sourceEndUs) &&
    sourceEndUs > asset.probe.durationUs &&
    asset.kind !== "image"
  ) {
    invariant(issues, path, `Clip source interval exceeds Source Asset ${asset.id} duration`);
  }
}

function validateRecordIdentity<T extends { id: string }>(
  record: Record<string, T>,
  path: readonly (string | number)[],
  label: string,
  issues: DomainValidationIssue[],
): void {
  for (const [key, value] of Object.entries(record)) {
    if (key !== value.id) {
      invariant(issues, [...path, key, "id"], `${label} record key must match its id`);
    }
  }
}

function validateDerivationGraph(
  variants: Record<string, TimelineVariantV1>,
  issues: DomainValidationIssue[],
): void {
  for (const variant of Object.values(variants)) {
    const visited = new Set<string>([variant.id]);
    let parentId = variant.derivedFromVariantId;
    while (parentId !== null) {
      const parent = variants[parentId];
      if (parent === undefined) {
        invariant(
          issues,
          ["variants", variant.id, "derivedFromVariantId"],
          `Derived Timeline variant references missing variant ${parentId}`,
        );
        break;
      }
      if (visited.has(parentId)) {
        invariant(
          issues,
          ["variants", variant.id, "derivedFromVariantId"],
          "Timeline variant derivation must not contain a cycle",
        );
        break;
      }
      visited.add(parentId);
      parentId = parent.derivedFromVariantId;
    }
  }
}

function validateProjectInvariants(
  project: ProjectSnapshotV1,
  issues: DomainValidationIssue[],
): void {
  validateRecordIdentity(project.assets, ["assets"], "Source Asset", issues);
  validateRecordIdentity(project.variants, ["variants"], "Timeline variant", issues);
  validateRecordIdentity(project.transcripts, ["transcripts"], "Transcript", issues);

  if (Object.keys(project.variants).length === 0) {
    invariant(issues, ["variants"], "A Project must contain at least one Timeline variant");
  }
  if (project.variants[project.activeVariantId] === undefined) {
    invariant(issues, ["activeVariantId"], "Active Timeline variant must exist in the Project");
  }

  for (const [variantId, variant] of Object.entries(project.variants)) {
    validateVariantInvariants(variant, ["variants", variantId], issues);
    variant.tracks.forEach((track, trackIndex) => {
      track.clips.forEach((clip, clipIndex) => {
        if (clip.assetId === null) return;
        const clipPath = ["variants", variantId, "tracks", trackIndex, "clips", clipIndex] as const;
        const asset = project.assets[clip.assetId];
        if (asset === undefined) {
          invariant(
            issues,
            [...clipPath, "assetId"],
            `Clip references missing Source Asset ${clip.assetId}`,
          );
          return;
        }
        validateAssetCompatibility(track, clip, asset, clipPath, issues);
      });
      for (const [issuePath, message] of transitionDurationIssues(track, project.assets)) {
        invariant(issues, ["variants", variantId, "tracks", trackIndex, ...issuePath], message);
      }
    });
  }

  for (const [transcriptId, transcript] of Object.entries(project.transcripts)) {
    if (project.assets[transcript.assetId] === undefined) {
      invariant(
        issues,
        ["transcripts", transcriptId, "assetId"],
        `Transcript references missing Source Asset ${transcript.assetId}`,
      );
    }
  }

  validateDerivationGraph(project.variants, issues);
}

export function createTimeUs(value: number): TimeUs {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new DomainValidationError("TimeUs", [
      {
        code: "invariant",
        path: [],
        message: "Time must be a non-negative safe integer number of microseconds",
      },
    ]);
  }
  return value;
}

export function createTimeRange(startUs: number, endUs: number): ImmutableTimeRange {
  return parseSchema("TimeRange", TimeRangeSchema, { startUs, endUs }, () => undefined);
}

export function createSourceAsset(input: unknown): ImmutableSourceAsset {
  return parseSchema("SourceAsset", SourceAssetV1Schema, input, () => undefined);
}

export function createClip(input: unknown): ImmutableClip {
  return parseSchema("Clip", ClipV1Schema, input, (clip, issues) => {
    validateClipIntervals(clip, [], issues);
  });
}

export function createTrack(input: unknown): ImmutableTrack {
  return parseSchema("Track", TrackV1Schema, input, (track, issues) => {
    validateTrackInvariants(track, [], issues);
  });
}

export function createTimelineVariant(input: unknown): ImmutableTimelineVariant {
  return parseSchema("TimelineVariant", TimelineVariantV1Schema, input, (variant, issues) => {
    validateVariantInvariants(variant, [], issues);
  });
}

export function createProject(input: unknown): ImmutableProject {
  return parseSchema("Project", ProjectSnapshotV1Schema, input, validateProjectInvariants);
}

export const createProjectSnapshot = createProject;

export function validateProject(input: unknown): DomainValidationResult<ImmutableProject> {
  try {
    return { success: true, value: createProject(input) };
  } catch (error) {
    if (error instanceof DomainValidationError) {
      return { success: false, issues: error.issues };
    }
    throw error;
  }
}

export const validateProjectSnapshot = validateProject;
