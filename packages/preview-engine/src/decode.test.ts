import { afterEach, describe, expect, it } from "vitest";

import { composeAt, isMediaLayer } from "./composition.js";
import { DecodeScheduler, planFrames, type FrameDecoder } from "./decode-scheduler.js";
import { createWorkerFrameDecoder, serveFrameDecoder } from "./decode-worker-protocol.js";
import { lessonSnapshot } from "./test-support.js";

interface Deferred {
  readonly assetId: string;
  readonly sourceTimeUs: number;
  readonly signal: AbortSignal;
  resolve(frame: string): void;
  reject(error: Error): void;
}

function controllableDecoder() {
  const requests: Deferred[] = [];
  const released: string[] = [];
  const decoder: FrameDecoder<string> = {
    decode(assetId, sourceTimeUs, signal) {
      return new Promise<string>((resolve, reject) => {
        requests.push({ assetId, sourceTimeUs, signal, resolve, reject });
        signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      });
    },
    release: (frame) => released.push(frame),
  };
  return { decoder, requests, released };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("planFrames", () => {
  it("plans each frame once, earliest deadline first, with images at time zero", () => {
    const snapshot = lessonSnapshot();
    const layersAt = (at: number) => composeAt(snapshot, at).layers.filter(isMediaLayer);
    const plan = planFrames(layersAt, 900_000, 200_000, 100_000);
    expect(plan.map((frame) => [frame.assetId, frame.sourceTimeUs, frame.deadlineUs])).toEqual([
      ["lecture", 1_900_000, 900_000],
      ["lecture", 2_000_000, 1_000_000],
      ["logo-image", 0, 1_000_000],
      ["lecture", 2_100_000, 1_100_000],
    ]);
  });

  it("skips unavailable media", () => {
    const snapshot = lessonSnapshot();
    const lecture = snapshot.assets["lecture"];
    if (lecture === undefined) throw new Error("No asset");
    snapshot.assets["lecture"] = { ...lecture, availability: "missing" };
    const layersAt = (at: number) => composeAt(snapshot, at).layers.filter(isMediaLayer);
    expect(planFrames(layersAt, 0, 0)).toEqual([]);
  });
});

describe("DecodeScheduler", () => {
  it("limits concurrent decodes and caches results", async () => {
    const { decoder, requests } = controllableDecoder();
    const ready: number[] = [];
    const scheduler = new DecodeScheduler({
      decoder,
      maxInFlight: 2,
      frameIntervalUs: 100,
      onFrameReady: (frame) => ready.push(frame.sourceTimeUs),
    });
    const plan = [0, 100, 200].map((sourceTimeUs) => ({
      assetId: "a",
      sourceTimeUs,
      deadlineUs: sourceTimeUs,
    }));
    scheduler.update(plan);
    expect([requests.length, scheduler.inFlightCount, scheduler.pendingCount]).toEqual([2, 2, 1]);
    requests[0]?.resolve("frame-0");
    await flush();
    expect(requests).toHaveLength(3);
    expect(ready).toEqual([0]);
    // Frame lookup aligns source time to the frame interval.
    expect(scheduler.frameFor({ assetId: "a", sourceTimeUs: 99, kind: "video" })).toBe("frame-0");
    expect(scheduler.frameFor({ assetId: "a", sourceTimeUs: 100, kind: "video" })).toBeUndefined();
    // A cached frame is not requested again.
    scheduler.update(plan);
    expect(requests).toHaveLength(3);
  });

  it("aborts decodes that leave the plan, as after a seek, without reporting errors", async () => {
    const { decoder, requests, released } = controllableDecoder();
    const errors: unknown[] = [];
    const scheduler = new DecodeScheduler({
      decoder,
      maxInFlight: 1,
      onError: (error) => errors.push(error),
    });
    scheduler.update([{ assetId: "a", sourceTimeUs: 0, deadlineUs: 0 }]);
    scheduler.update([{ assetId: "a", sourceTimeUs: 3_000_000, deadlineUs: 3_000_000 }]);
    await flush();
    expect(requests[0]?.signal.aborted).toBe(true);
    expect(requests[1]?.sourceTimeUs).toBe(3_000_000);
    requests[1]?.reject(new Error("corrupt"));
    await flush();
    expect(errors).toEqual([new Error("corrupt")]);
    expect(released).toEqual([]);
  });

  it("releases evicted and invalidated frames", async () => {
    const { decoder, requests, released } = controllableDecoder();
    const scheduler = new DecodeScheduler({
      decoder,
      maxInFlight: 4,
      cacheSize: 2,
      frameIntervalUs: 1,
    });
    scheduler.update([1, 2, 3].map((t) => ({ assetId: "a", sourceTimeUs: t, deadlineUs: t })));
    requests.forEach((request) => request.resolve(`f${String(request.sourceTimeUs)}`));
    await flush();
    expect(released).toEqual(["f1"]);
    scheduler.invalidateAsset("a");
    expect(released).toEqual(["f1", "f2", "f3"]);
    scheduler.dispose();
  });
});

describe("decode worker protocol", () => {
  const channels: MessageChannel[] = [];
  afterEach(() => {
    for (const channel of channels.splice(0)) {
      channel.port1.close();
      channel.port2.close();
    }
  });

  it("decodes through a worker port and cancels in the worker", async () => {
    const channel = new MessageChannel();
    channels.push(channel);
    const worker = controllableDecoder();
    const stop = serveFrameDecoder(channel.port2, worker.decoder);
    const released: string[] = [];
    const client = createWorkerFrameDecoder<string>(channel.port1, (frame) => released.push(frame));

    const first = client.decode("a", 10, new AbortController().signal);
    await flush();
    expect(worker.requests.map((request) => [request.assetId, request.sourceTimeUs])).toEqual([
      ["a", 10],
    ]);
    worker.requests[0]?.resolve("pixels");
    await expect(first).resolves.toBe("pixels");

    const controller = new AbortController();
    const second = client.decode("a", 20, controller.signal);
    await flush();
    controller.abort();
    await expect(second).rejects.toMatchObject({ name: "AbortError" });
    await flush();
    expect(worker.requests[1]?.signal.aborted).toBe(true);

    const third = client.decode("b", 30, new AbortController().signal);
    await flush();
    worker.requests[2]?.reject(new Error("Unsupported codec"));
    await expect(third).rejects.toThrow("Unsupported codec");
    stop();
    client.dispose();
  });
});
