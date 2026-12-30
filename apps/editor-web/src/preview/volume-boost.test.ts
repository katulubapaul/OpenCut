import { describe, expect, it } from "vitest";

import { createVolumeBoost } from "./preview-environment.js";

/** A stand-in for the browser's Web Audio, recording what is routed. */
function fakeScope(initialState: AudioContextState) {
  const routed: { element: unknown; gain: { value: number } }[] = [];
  let resumed = 0;
  class FakeContext {
    public state: AudioContextState = initialState;
    public readonly destination = {};
    public resume() {
      resumed += 1;
      this.state = "running";
      return Promise.resolve();
    }
    public createGain() {
      return { gain: { value: 1 }, connect: (target: unknown) => target };
    }
    public createMediaElementSource(element: unknown) {
      return {
        connect: (node: { gain: { value: number } }) => {
          routed.push({ element, gain: node.gain });
          return node;
        },
      };
    }
  }
  return {
    scope: { AudioContext: FakeContext } as unknown as Window & typeof globalThis,
    routed,
    resumed: () => resumed,
  };
}

const element = () => ({ volume: 1 }) as HTMLMediaElement;

describe("preview volume boost", () => {
  it("uses the element's own volume up to 100%, and Web Audio above it", () => {
    const fake = fakeScope("running");
    const boost = createVolumeBoost(fake.scope);
    const quiet = element();
    boost.set(quiet, 0.4);
    expect(quiet.volume).toBe(0.4);
    expect(fake.routed).toEqual([]);

    const loud = element();
    boost.set(loud, 2.5);
    expect(loud.volume).toBe(1);
    expect(fake.routed).toEqual([{ element: loud, gain: { value: 2.5 } }]);
    // Once routed, lower levels use the element again and the boost goes back to 1.
    boost.set(loud, 0.5);
    expect([loud.volume, fake.routed[0]?.gain.value]).toEqual([0.5, 1]);
    expect(fake.routed).toHaveLength(1);
  });

  it("does not route while the audio context is suspended, so sound is never cut off", () => {
    const fake = fakeScope("suspended");
    const boost = createVolumeBoost(fake.scope);
    const loud = element();
    boost.set(loud, 2);
    // Plays at its own level meanwhile, and asks the context to start.
    expect(loud.volume).toBe(1);
    expect(fake.routed).toEqual([]);
    expect(fake.resumed()).toBe(1);
    boost.set(loud, 2);
    expect(fake.routed).toHaveLength(1);
  });
});
