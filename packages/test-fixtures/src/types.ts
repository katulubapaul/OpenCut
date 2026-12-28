import type {
  ClipV1,
  ProjectSnapshotV1,
  SourceAssetV1,
  TimelineVariantV1,
  TrackV1,
  TranscriptSegmentV1,
  TranscriptV1,
  TranscriptWordV1,
} from "@opencut/contracts";

export type AssetKind = SourceAssetV1["kind"];
export type AssetAvailability = SourceAssetV1["availability"];
export type AspectRatio = TimelineVariantV1["aspectRatio"];
export type TrackKind = TrackV1["kind"];
export type TimeUs = number;

export type FixtureMediaProbe = SourceAssetV1["probe"];
export type FixtureSourceAsset = SourceAssetV1;
export type FixtureClip = ClipV1;
export type FixtureTrack = TrackV1;
export type FixtureTimelineVariant = TimelineVariantV1;
export type FixtureTranscriptWord = TranscriptWordV1;
export type FixtureTranscriptSegment = TranscriptSegmentV1;
export type FixtureTranscript = TranscriptV1;
export type FixtureProjectSnapshot = ProjectSnapshotV1;
