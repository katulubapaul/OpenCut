import { describe, expect, it } from "vitest";
import * as fc from "fast-check";
import { FakeClock } from "./fake-clock.js";
import {
  platformProjectArbitrary,
  projectArbitrary,
  transcriptSegmentsArbitrary,
} from "./generators.js";
import { deterministicFingerprint } from "./ids.js";
import { cloneFixtureBytes, MEDIA_FIXTURES } from "./media.js";
import { buildEducationalProject, ProjectBuilder } from "./project-builder.js";
import { RecordingToolTransport } from "./recording-transport.js";

function activeVariant(project: ReturnType<ProjectBuilder["build"]>) {
  const variant = project.variants[project.activeVariantId];
  if (variant === undefined) throw new Error("Missing active variant in test fixture");
  return variant;
}

describe("deterministic media fixtures", () => {
  it("returns byte-identical copies without exposing mutable fixture bytes", () => {
    const first = cloneFixtureBytes(MEDIA_FIXTURES.spokenAudio);
    const second = cloneFixtureBytes(MEDIA_FIXTURES.spokenAudio);

    expect(first).toEqual(second);
    expect(new TextDecoder().decode(first.slice(0, 4))).toBe("RIFF");
    first[0] = 0;
    expect(second[0]).toBe("R".charCodeAt(0));
    expect(deterministicFingerprint(second)).toBe(MEDIA_FIXTURES.spokenAudio.fingerprint);
  });

  it("provides exact horizontal and vertical export aspect ratios", () => {
    const horizontal = MEDIA_FIXTURES.youtubeImage.expectedProbe.streams[0]!;
    const vertical = MEDIA_FIXTURES.tiktokImage.expectedProbe.streams[0]!;
    expect(horizontal.width! / horizontal.height!).toBe(16 / 9);
    expect(vertical.width! / vertical.height!).toBe(9 / 16);
  });
});

describe("ProjectBuilder", () => {
  it("builds valid independent project snapshots with captions and variants", () => {
    const project = buildEducationalProject();
    const vertical = activeVariant(project);
    const original = project.variants[vertical.derivedFromVariantId!];

    expect(original?.aspectRatio).toBe("16:9");
    expect(vertical.aspectRatio).toBe("9:16");
    expect(vertical.tracks.flatMap((track) => track.clips)).toHaveLength(3);
    expect(Object.values(project.transcripts)).toHaveLength(1);

    vertical.tracks[0]!.clips.length = 0;
    expect(original?.tracks[0]?.clips).toHaveLength(1);
  });

  it("rejects clips whose source range exceeds the asset", () => {
    const builder = new ProjectBuilder();
    const asset = builder.withAsset(MEDIA_FIXTURES.spokenAudio);
    const track = builder.withTrack("audio");
    expect(() => builder.withClip(track.id, asset.id, { sourceDurationUs: 250_001 })).toThrow(
      "exceeds the source asset duration",
    );
  });
});

describe("FakeClock", () => {
  it("runs equal-time callbacks in registration order and reschedules intervals", () => {
    const clock = new FakeClock(100);
    const events: string[] = [];
    const interval = clock.setInterval(() => events.push(`interval:${clock.now()}`), 5);
    clock.setTimeout(() => events.push(`timeout:${clock.now()}`), 5);

    clock.advanceBy(10);
    clock.clearTimer(interval);

    expect(events).toEqual(["interval:105", "timeout:105", "interval:110"]);
    expect(clock.now()).toBe(110);
    expect(clock.pendingTimerCount()).toBe(0);
  });
});

describe("RecordingToolTransport", () => {
  it("records exact approved inputs and protects the recording from later mutation", async () => {
    const transport = new RecordingToolTransport<{ result: string }>().queueResponse({
      result: "ok",
    });
    const inputs = { query: "fractions", nested: { limit: 3 } };

    await transport.invoke("research-server", "search", inputs);
    inputs.nested.limit = 99;

    expect(transport.calls()).toEqual([
      {
        sequence: 0,
        request: {
          serverId: "research-server",
          toolName: "search",
          inputs: { query: "fractions", nested: { limit: 3 } },
        },
      },
    ]);
  });
});

describe("fast-check generators", () => {
  it("sample only structurally valid projects, transcripts, and platform variants", () => {
    const projects = fc.sample(projectArbitrary, { seed: 73, numRuns: 20 });
    const transcripts = fc.sample(transcriptSegmentsArbitrary, { seed: 73, numRuns: 20 });
    const platformProjects = fc.sample(platformProjectArbitrary, { seed: 73, numRuns: 20 });

    for (const project of projects) {
      const variant = activeVariant(project);
      expect(variant.tracks[0]?.clips[0]?.timelineDurationUs).toBeGreaterThan(0);
      expect(variant.tracks[0]?.clips[0]?.assetId).toSatisfy(
        (id: string) => project.assets[id] !== undefined,
      );
    }
    for (const segments of transcripts) {
      expect(
        segments.every(
          (segment) =>
            segment.startUs < segment.endUs &&
            segment.words.every(
              (word) => word.startUs >= segment.startUs && word.endUs <= segment.endUs,
            ),
        ),
      ).toBe(true);
    }
    for (const { platform, project } of platformProjects) {
      expect(activeVariant(project).aspectRatio).toBe(platform === "youtube" ? "16:9" : "9:16");
    }
  });
});
