import { CHROMA_KEY_LUMA, type ChromaKeyCoefficients, type ColorMatrix } from "@opencut/contracts";
import { fontRegistrations } from "@opencut/fonts";
import {
  chooseDecodePath,
  createWebGlTransitionDrawing,
  detectPreviewCapabilities,
  MediaElementRuntime,
  performanceClock,
  type Canvas2DLike,
  type DecodePath,
  type DrawableFrame,
  type FrameDecoder,
  type MonotonicClock,
  type TransitionDrawing,
  type VideoElementLike,
} from "@opencut/preview-engine";

/*
 * Browser services the Preview needs, behind one interface so tests can substitute them.
 *
 * Decode path: WebCodecs needs an MP4 demuxer that is not part of the MVP yet, so the
 * browser environment always uses media elements (`preferWebCodecs: false`). Capability
 * detection still runs, so the Preview can report what the browser supports.
 *
 * Clock: the performance clock. While playing, the leading media element sets Timeline
 * time (see MediaElementRuntime), and the clock only carries time between its readings
 * and through parts with no media.
 */

export interface PreviewRuntime {
  readonly decoder: FrameDecoder<DrawableFrame>;
  readonly live: MediaElementRuntime;
  dispose(): void;
}

export interface PreviewEnvironment {
  readonly decodePath: DecodePath | null;
  getContext(canvas: HTMLCanvasElement): Canvas2DLike | null;
  /** Applies a colour matrix while drawing; without it, colour correction is not shown. */
  readonly colorFilter?: (matrix: ColorMatrix) => string | null;
  /** SVG filters for green screen (see createKeyFilters). */
  readonly keyFilter?: (coefficients: ChromaKeyCoefficients) => string | null;
  /** Draws Transitions with WebGL; without it the Preview shows them as dissolves. */
  readonly transitions?: TransitionDrawing;
  /**
   * Loads Bundled Font files for Text Overlays (the files export uses too): the given
   * files, or every file when none are given. Each file is fetched once. Resolves when
   * they are ready, so the Preview can redraw text that was drawn before them.
   */
  loadFonts?(files?: readonly string[]): Promise<void>;
  readonly clock: MonotonicClock;
  /** Called on Play, before playback starts. */
  prepareClock(): Promise<void>;
  requestFrame(callback: () => void): unknown;
  cancelFrame(handle: unknown): void;
  createRuntime(options: {
    readonly resolveMediaUrl: (assetId: string) => Promise<string | null>;
    readonly assetKind: (assetId: string) => string | undefined;
  }): PreviewRuntime;
}

/** A clock that can switch from the performance clock to the Web Audio clock. */
class SwitchableClock implements MonotonicClock {
  #source: MonotonicClock;
  public constructor(initial: MonotonicClock) {
    this.#source = initial;
  }
  public use(source: MonotonicClock): void {
    this.#source = source;
  }
  public nowUs(): number {
    return this.#source.nowUs();
  }
}

/** Decodes still images once with `createImageBitmap`; videos go to the media runtime. */
function withImageDecoding(
  runtime: MediaElementRuntime,
  options: Parameters<PreviewEnvironment["createRuntime"]>[0],
): FrameDecoder<DrawableFrame> {
  const images = new Map<string, Promise<ImageBitmap>>();
  return {
    async decode(assetId, sourceTimeUs, signal) {
      if (options.assetKind(assetId) !== "image") {
        return runtime.decode(assetId, sourceTimeUs, signal);
      }
      let bitmap = images.get(assetId);
      if (bitmap === undefined) {
        bitmap = (async () => {
          const url = await options.resolveMediaUrl(assetId);
          if (url === null) throw new Error("The image cannot be loaded.");
          const response = await fetch(url, { credentials: "omit" });
          if (!response.ok) throw new Error("The image cannot be loaded.");
          return createImageBitmap(await response.blob());
        })();
        images.set(assetId, bitmap);
        bitmap.catch(() => images.delete(assetId));
      }
      const image = await bitmap;
      // Images are shared between frames, so they are not released per frame.
      return { image, width: image.width, height: image.height, shared: true } as DrawableFrame;
    },
    release(frame) {
      if ((frame as { shared?: boolean }).shared === true) return;
      runtime.release(frame);
    },
  };
}

/** Each Bundled Font file is loaded at most once per document, from the Local Service. */
const loadedFonts = new WeakMap<Document, Map<string, Promise<void>>>();

function loadBundledFonts(
  scope: Window & typeof globalThis,
  files: readonly string[] | undefined,
): Promise<void> {
  let loaded = loadedFonts.get(scope.document);
  if (loaded === undefined) {
    loaded = new Map();
    loadedFonts.set(scope.document, loaded);
  }
  const cache = loaded;
  const wanted =
    files === undefined
      ? fontRegistrations()
      : fontRegistrations().filter((item) => files.includes(item.file));
  return Promise.all(
    wanted.map(({ file, family, weights }) => {
      const existing = cache.get(file);
      if (existing !== undefined) return existing;
      const face = new scope.FontFace(family, `url("/api/fonts/${encodeURIComponent(file)}")`, {
        weight: weights,
      });
      const loading = face.load().then(
        (ready) => {
          scope.document.fonts.add(ready);
        },
        () => {
          // A font that cannot load falls back to the browser's sans serif; the rest still load.
        },
      );
      cache.set(file, loading);
      return loading;
    }),
  ).then(() => undefined);
}

/**
 * Plays media louder than its own level (volume boost and loudness levelling). A media
 * element's volume stops at 1, so an element that needs more is routed once through a
 * Web Audio gain node. Elements are routed only while the audio context is running:
 * routed sound plays through the context, so routing while it is suspended (before the
 * first click or key press) would silence it. Until then the element plays at 1.
 */
export function createVolumeBoost(scope: Window & typeof globalThis) {
  let context: AudioContext | null = null;
  const routed = new WeakMap<HTMLMediaElement, GainNode>();
  return {
    set(element: HTMLMediaElement, gain: number): void {
      const node = routed.get(element);
      if (node !== undefined) {
        const level = Math.min(1, gain);
        if (element.volume !== level) element.volume = level;
        const boostBy = Math.max(1, gain);
        if (node.gain.value !== boostBy) node.gain.value = boostBy;
        return;
      }
      if (gain <= 1 || typeof scope.AudioContext !== "function") {
        element.volume = Math.min(1, gain);
        return;
      }
      element.volume = 1;
      try {
        context ??= new scope.AudioContext();
        if (context.state !== "running") {
          void context.resume().catch(() => undefined);
          return;
        }
        const boost = context.createGain();
        boost.gain.value = gain;
        context.createMediaElementSource(element).connect(boost).connect(context.destination);
        routed.set(element, boost);
      } catch {
        // Without Web Audio the element plays at its own level.
      }
    },
  };
}

/**
 * Colour matrices as SVG filters for the canvas: each distinct matrix becomes one
 * `<filter>` with an feColorMatrix working on gamma-encoded values (as FFmpeg's
 * colorchannelmixer does), and the canvas draws with `filter: url(#id)`. Filters are kept
 * for reuse, up to a limit.
 */
export function createColorFilters(scope: Window & typeof globalThis) {
  const NS = "http://www.w3.org/2000/svg";
  const ids = new Map<string, string>();
  let svg: SVGSVGElement | null = null;
  return (matrix: ColorMatrix): string | null => {
    const values = [
      ...matrix.flatMap((row) => [row[0], row[1], row[2], 0, row[3]]),
      ...[0, 0, 0, 1, 0],
    ]
      .map((value) => value.toFixed(5))
      .join(" ");
    const existing = ids.get(values);
    if (existing !== undefined) return `url(#${existing})`;
    try {
      if (svg === null) {
        svg = scope.document.createElementNS(NS, "svg");
        svg.setAttribute("width", "0");
        svg.setAttribute("height", "0");
        svg.setAttribute("aria-hidden", "true");
        svg.style.position = "absolute";
        scope.document.body.appendChild(svg);
      }
      if (ids.size >= 256) {
        ids.clear();
        svg.replaceChildren();
      }
      const id = `opencut-color-${String(ids.size)}`;
      const filter = scope.document.createElementNS(NS, "filter");
      filter.id = id;
      filter.setAttribute("color-interpolation-filters", "sRGB");
      const fe = scope.document.createElementNS(NS, "feColorMatrix");
      fe.setAttribute("type", "matrix");
      fe.setAttribute("values", values);
      filter.appendChild(fe);
      svg.appendChild(filter);
      ids.set(values, id);
      return `url(#${id})`;
    } catch {
      return null;
    }
  };
}

/**
 * Green screen as SVG filters, with the formulas of chroma-key.ts on gamma-encoded values:
 *
 *   w     = clamp(spillWeight · p)              feColorMatrix (clamped by SVG)
 *   p'    = p - spill · w · (p - L(p))          two products and two sums (feComposite)
 *   alpha = clamp(alpha · p)                    feColorMatrix
 *   out   = p' with alpha                       feComposite "in"
 *
 * Each distinct setting becomes one `<filter>`, kept for reuse up to a limit.
 */
export function createKeyFilters(scope: Window & typeof globalThis) {
  const NS = "http://www.w3.org/2000/svg";
  const ids = new Map<string, string>();
  let svg: SVGSVGElement | null = null;
  const fixed = (values: readonly number[]) => values.map((value) => value.toFixed(5)).join(" ");
  return (key: ChromaKeyCoefficients): string | null => {
    const signature = fixed([...key.alpha, ...key.spillWeight, key.spill]);
    const existing = ids.get(signature);
    if (existing !== undefined) return `url(#${existing})`;
    try {
      if (svg === null) {
        svg = scope.document.createElementNS(NS, "svg");
        svg.setAttribute("width", "0");
        svg.setAttribute("height", "0");
        svg.setAttribute("aria-hidden", "true");
        svg.style.position = "absolute";
        scope.document.body.appendChild(svg);
      }
      if (ids.size >= 64) {
        ids.clear();
        svg.replaceChildren();
      }
      const id = `opencut-key-${String(ids.size)}`;
      const filter = scope.document.createElementNS(NS, "filter");
      filter.id = id;
      filter.setAttribute("color-interpolation-filters", "sRGB");
      filter.setAttribute("x", "0");
      filter.setAttribute("y", "0");
      filter.setAttribute("width", "1");
      filter.setAttribute("height", "1");
      const add = (name: string, attributes: Record<string, string>) => {
        const element = scope.document.createElementNS(NS, name);
        for (const [attribute, value] of Object.entries(attributes)) {
          element.setAttribute(attribute, value);
        }
        filter.appendChild(element);
      };
      const rows = (
        r: readonly number[],
        g: readonly number[],
        b: readonly number[],
        a: readonly number[],
      ) =>
        fixed(
          [r, g, b, a].flatMap((row) => [
            row[0] ?? 0,
            row[1] ?? 0,
            row[2] ?? 0,
            row[3] ?? 0,
            row[4] ?? 0,
          ]),
        );
      const [lr, lg, lb] = CHROMA_KEY_LUMA;
      const opaque = [0, 0, 0, 0, 1];
      if (key.spill > 0) {
        const [wr, wg, wb, wc] = key.spillWeight;
        const weight = [wr, wg, wb, 0, wc];
        add("feColorMatrix", {
          in: "SourceGraphic",
          type: "matrix",
          values: rows(weight, weight, weight, opaque),
          result: "weight",
        });
        const luma = [lr, lg, lb, 0, 0];
        add("feColorMatrix", {
          in: "SourceGraphic",
          type: "matrix",
          values: rows(luma, luma, luma, opaque),
          result: "luma",
        });
        add("feComposite", {
          in: "SourceGraphic",
          in2: "weight",
          operator: "arithmetic",
          k1: "1",
          k2: "0",
          k3: "0",
          k4: "0",
          result: "pw",
        });
        add("feComposite", {
          in: "luma",
          in2: "weight",
          operator: "arithmetic",
          k1: "1",
          k2: "0",
          k3: "0",
          k4: "0",
          result: "lw",
        });
        add("feComposite", {
          in: "SourceGraphic",
          in2: "pw",
          operator: "arithmetic",
          k1: "0",
          k2: "1",
          k3: (-key.spill).toFixed(5),
          k4: "0",
          result: "less",
        });
        add("feComposite", {
          in: "less",
          in2: "lw",
          operator: "arithmetic",
          k1: "0",
          k2: "1",
          k3: key.spill.toFixed(5),
          k4: "0",
          result: "despilled",
        });
      }
      const [ar, ag, ab, ac] = key.alpha;
      add("feColorMatrix", {
        in: "SourceGraphic",
        type: "matrix",
        values: rows([0, 0, 0, 0, 0], [0, 0, 0, 0, 0], [0, 0, 0, 0, 0], [ar, ag, ab, 0, ac]),
        result: "alpha",
      });
      add("feComposite", {
        in: key.spill > 0 ? "despilled" : "SourceGraphic",
        in2: "alpha",
        operator: "in",
      });
      svg.appendChild(filter);
      ids.set(signature, id);
      return `url(#${id})`;
    } catch {
      return null;
    }
  };
}

export function browserPreviewEnvironment(
  scope: Window & typeof globalThis = window,
): PreviewEnvironment {
  const capabilities = detectPreviewCapabilities(scope as unknown as Record<string, unknown>);
  const clock = new SwitchableClock(performanceClock(scope.performance));
  const boost = createVolumeBoost(scope);
  const colorFilter = createColorFilters(scope);
  const keyFilter = createKeyFilters(scope);
  return {
    decodePath: chooseDecodePath(capabilities, { preferWebCodecs: false }),
    clock,
    colorFilter,
    keyFilter,
    getContext(canvas) {
      return canvas.getContext("2d") as unknown as Canvas2DLike | null;
    },
    transitions: createWebGlTransitionDrawing({
      createCanvas: (width, height) => {
        if (typeof scope.OffscreenCanvas === "function") {
          return new scope.OffscreenCanvas(width, height);
        }
        const canvas = scope.document.createElement("canvas");
        canvas.width = width;
        canvas.height = height;
        return canvas;
      },
    }),
    loadFonts: (files) =>
      typeof scope.FontFace === "function" ? loadBundledFonts(scope, files) : Promise.resolve(),
    async prepareClock() {
      // Nothing to prepare. The Web Audio clock is not used: all sound plays through the
      // media elements, which lead Timeline time while playing, and an AudioContext's
      // clock can stand still for seconds after it starts (or for good, without an audio
      // device), which froze playback. The performance clock always advances.
    },
    requestFrame: (callback) => scope.requestAnimationFrame(() => callback()),
    cancelFrame: (handle) => scope.cancelAnimationFrame(handle as number),
    createRuntime(options) {
      const live = new MediaElementRuntime({
        createElement: () => scope.document.createElement("video") as unknown as VideoElementLike,
        resolveMediaUrl: options.resolveMediaUrl,
        capture: async (element) => {
          const bitmap = await createImageBitmap(element as unknown as HTMLVideoElement);
          return { image: bitmap, width: bitmap.width, height: bitmap.height };
        },
        releaseFrame: (frame) => (frame.image as ImageBitmap).close(),
        setGain: (element, gain) => boost.set(element as unknown as HTMLMediaElement, gain),
      });
      return { decoder: withImageDecoding(live, options), live, dispose: () => live.dispose() };
    },
  };
}
