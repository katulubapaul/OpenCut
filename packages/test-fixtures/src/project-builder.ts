import { createDeterministicIdFactory } from "./ids.js";
import { MEDIA_FIXTURES, type DeterministicMediaFixture } from "./media.js";
import type {
  AspectRatio,
  FixtureClip,
  FixtureProjectSnapshot,
  FixtureSourceAsset,
  FixtureTrack,
  FixtureTranscript,
  FixtureTranscriptSegment,
  FixtureTimelineVariant,
  TrackKind,
} from "./types.js";

function clone<T>(value: T): T {
  return structuredClone(value);
}

export class ProjectBuilder {
  private readonly nextId: (prefix?: string) => string;
  private readonly snapshot: FixtureProjectSnapshot;

  public constructor(seed = "project") {
    this.nextId = createDeterministicIdFactory(seed);
    const variantId = this.nextId("variant");
    this.snapshot = {
      schemaVersion: 1,
      projectId: this.nextId("project"),
      revision: 0,
      name: "Fixture Project",
      settings: { autosaveInactivityMs: 2_000, previewQuality: "full" },
      assets: {},
      transcripts: {},
      variants: {
        [variantId]: {
          id: variantId,
          derivedFromVariantId: null,
          aspectRatio: "16:9",
          durationUs: 0,
          tracks: [],
          safeZonePreset: "youtube",
        },
      },
      activeVariantId: variantId,
      history: { cursor: 0, entries: [] },
    };
  }

  public named(name: string): this {
    this.snapshot.name = name;
    return this;
  }

  public withAsset(
    media: DeterministicMediaFixture = MEDIA_FIXTURES.youtubeImage,
    overrides: Partial<FixtureSourceAsset> = {},
  ): FixtureSourceAsset {
    const id = overrides.id ?? this.nextId("asset");
    const asset: FixtureSourceAsset = {
      id,
      kind: media.kind,
      sourceUri: `file:///fixtures/${media.name}`,
      fingerprint: media.fingerprint,
      probe: clone(media.expectedProbe),
      proxy: null,
      availability: "available",
      ...clone(overrides),
    };
    this.snapshot.assets[id] = asset;
    return clone(asset);
  }

  public withTrack(kind: TrackKind, overrides: Partial<FixtureTrack> = {}): FixtureTrack {
    const variant = this.activeVariant();
    const track: FixtureTrack = {
      id: overrides.id ?? this.nextId("track"),
      kind,
      order: overrides.order ?? variant.tracks.length,
      rippleEnabled: overrides.rippleEnabled ?? true,
      clips: clone(overrides.clips ?? []),
    };
    variant.tracks.push(track);
    this.canonicalizeTracks(variant);
    return clone(track);
  }

  public withClip(
    trackId: string,
    assetId: string | null,
    overrides: Partial<FixtureClip> = {},
  ): FixtureClip {
    const track = this.requireTrack(trackId);
    const asset = assetId === null ? null : this.snapshot.assets[assetId];
    if (assetId !== null && asset === undefined) throw new Error(`Unknown asset: ${assetId}`);
    const durationUs = overrides.timelineDurationUs ?? asset?.probe.durationUs ?? 1_000_000;
    const clip: FixtureClip = {
      id: overrides.id ?? this.nextId("clip"),
      assetId,
      timelineStartUs: overrides.timelineStartUs ?? 0,
      timelineDurationUs: durationUs,
      sourceStartUs: overrides.sourceStartUs ?? 0,
      sourceDurationUs: overrides.sourceDurationUs ?? durationUs,
      transform: overrides.transform ?? null,
      gain: overrides.gain ?? (track.kind === "audio" ? 1 : null),
      generatedContent: overrides.generatedContent ?? null,
      // Sound settings appear only when a test sets them, as in real Projects.
      ...(overrides.muted === undefined ? {} : { muted: overrides.muted }),
      ...(overrides.fadeInUs === undefined ? {} : { fadeInUs: overrides.fadeInUs }),
      ...(overrides.fadeOutUs === undefined ? {} : { fadeOutUs: overrides.fadeOutUs }),
      ...(overrides.color === undefined ? {} : { color: overrides.color }),
      ...(overrides.chromaKey === undefined ? {} : { chromaKey: overrides.chromaKey }),
      ...(overrides.equation === undefined ? {} : { equation: overrides.equation }),
    };
    this.assertClip(clip, asset);
    track.clips.push(clone(clip));
    track.clips.sort(
      (left, right) =>
        left.timelineStartUs - right.timelineStartUs || left.id.localeCompare(right.id),
    );
    this.recalculateDuration(this.activeVariant());
    return clone(clip);
  }

  public withTranscript(
    assetId: string,
    segments: FixtureTranscriptSegment[],
    overrides: Partial<FixtureTranscript> = {},
  ): FixtureTranscript {
    if (this.snapshot.assets[assetId] === undefined) throw new Error(`Unknown asset: ${assetId}`);
    const transcript: FixtureTranscript = {
      schemaVersion: 1,
      id: overrides.id ?? this.nextId("transcript"),
      assetId,
      language: overrides.language ?? "en",
      status: overrides.status ?? "completed",
      segments: clone(segments),
      failedRanges: clone(overrides.failedRanges ?? []),
    };
    for (const segment of transcript.segments) {
      if (segment.startUs < 0 || segment.endUs <= segment.startUs) {
        throw new RangeError("Transcript segments must have positive half-open ranges");
      }
      if (
        segment.words.some((word) => word.startUs < segment.startUs || word.endUs > segment.endUs)
      ) {
        throw new RangeError("Transcript words must remain within their segment");
      }
    }
    this.snapshot.transcripts[transcript.id] = transcript;
    return clone(transcript);
  }

  public createVariant(aspectRatio: AspectRatio): FixtureTimelineVariant {
    const source = this.activeVariant();
    const id = this.nextId("variant");
    const variant: FixtureTimelineVariant = {
      ...clone(source),
      id,
      derivedFromVariantId: source.id,
      aspectRatio,
      safeZonePreset: aspectRatio === "16:9" ? "youtube" : "tiktok",
    };
    this.snapshot.variants[id] = variant;
    this.snapshot.activeVariantId = id;
    return clone(variant);
  }

  public build(): FixtureProjectSnapshot {
    return clone(this.snapshot);
  }

  private activeVariant(): FixtureTimelineVariant {
    const variant = this.snapshot.variants[this.snapshot.activeVariantId];
    if (variant === undefined) throw new Error("Active fixture variant is missing");
    return variant;
  }

  private requireTrack(trackId: string): FixtureTrack {
    const track = this.activeVariant().tracks.find((candidate) => candidate.id === trackId);
    if (track === undefined) throw new Error(`Unknown track: ${trackId}`);
    return track;
  }

  private assertClip(clip: FixtureClip, asset: FixtureSourceAsset | null | undefined): void {
    if (
      clip.timelineStartUs < 0 ||
      clip.timelineDurationUs <= 0 ||
      clip.sourceStartUs < 0 ||
      clip.sourceDurationUs <= 0
    ) {
      throw new RangeError("Clip times must form non-negative, positive-duration ranges");
    }
    if (
      asset !== null &&
      asset !== undefined &&
      asset.kind !== "image" &&
      clip.sourceStartUs + clip.sourceDurationUs > asset.probe.durationUs
    ) {
      throw new RangeError("Clip source range exceeds the source asset duration");
    }
  }

  private canonicalizeTracks(variant: FixtureTimelineVariant): void {
    variant.tracks.sort(
      (left, right) => left.order - right.order || left.id.localeCompare(right.id),
    );
  }

  private recalculateDuration(variant: FixtureTimelineVariant): void {
    variant.durationUs = variant.tracks.reduce(
      (duration, track) =>
        Math.max(
          duration,
          ...track.clips.map((clip) => clip.timelineStartUs + clip.timelineDurationUs),
        ),
      0,
    );
  }
}

export function buildEducationalProject(seed = "education"): FixtureProjectSnapshot {
  const builder = new ProjectBuilder(seed).named("Deterministic Education Edit");
  const video = builder.withAsset(MEDIA_FIXTURES.youtubeImage);
  const audio = builder.withAsset(MEDIA_FIXTURES.spokenAudio);
  const videoTrack = builder.withTrack("video");
  const audioTrack = builder.withTrack("audio");
  const captionTrack = builder.withTrack("caption", { rippleEnabled: false });
  builder.withClip(videoTrack.id, video.id, {
    timelineDurationUs: 5_000_000,
    sourceDurationUs: 5_000_000,
  });
  builder.withClip(audioTrack.id, audio.id, {
    timelineDurationUs: 250_000,
    sourceDurationUs: 250_000,
  });
  builder.withClip(captionTrack.id, null, {
    timelineStartUs: 25_000,
    timelineDurationUs: 200_000,
    sourceDurationUs: 200_000,
    generatedContent: {
      type: "caption",
      text: "Learn one clear idea.",
      style: {
        fontFamily: "Inter",
        fontSizePx: 48,
        color: "#ffffff",
        backgroundColor: "#000000",
        align: "center",
      },
    },
  });
  builder.withTranscript(audio.id, [
    {
      id: "segment-education-0000",
      startUs: 25_000,
      endUs: 225_000,
      text: "Learn one clear idea.",
      words: [
        { id: "word-education-0000", text: "Learn", startUs: 25_000, endUs: 75_000, confidence: 1 },
        { id: "word-education-0001", text: "one", startUs: 75_000, endUs: 115_000, confidence: 1 },
        {
          id: "word-education-0002",
          text: "clear",
          startUs: 115_000,
          endUs: 165_000,
          confidence: 1,
        },
        {
          id: "word-education-0003",
          text: "idea.",
          startUs: 165_000,
          endUs: 225_000,
          confidence: 1,
        },
      ],
    },
  ]);
  builder.createVariant("9:16");
  return builder.build();
}
