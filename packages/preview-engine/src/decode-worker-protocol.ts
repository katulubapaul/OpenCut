import type { FrameDecoder } from "./decode-scheduler.js";

/*
 * Main-thread and worker sides of off-thread decoding. The main thread sends `decode`
 * and `cancel` messages; the worker answers each decode once with `frame` or `error`.
 * Frames are transferred, not copied (ImageBitmap and VideoFrame are transferable).
 */

export const DECODE_WORKER_PROTOCOL = "opencut.preview-decode.v1";

export type DecodeWorkerRequest =
  | {
      readonly protocol: typeof DECODE_WORKER_PROTOCOL;
      readonly type: "decode";
      readonly id: number;
      readonly assetId: string;
      readonly sourceTimeUs: number;
    }
  | {
      readonly protocol: typeof DECODE_WORKER_PROTOCOL;
      readonly type: "cancel";
      readonly id: number;
    };

export type DecodeWorkerResponse<Frame> =
  | {
      readonly protocol: typeof DECODE_WORKER_PROTOCOL;
      readonly type: "frame";
      readonly id: number;
      readonly frame: Frame;
    }
  | {
      readonly protocol: typeof DECODE_WORKER_PROTOCOL;
      readonly type: "error";
      readonly id: number;
      readonly message: string;
    };

export interface MessagePortLike {
  postMessage(message: unknown, transfer?: Transferable[]): void;
  addEventListener(type: "message", listener: (event: { data: unknown }) => void): void;
  removeEventListener(type: "message", listener: (event: { data: unknown }) => void): void;
  start?(): void;
}

function isProtocolMessage(
  value: unknown,
): value is { protocol: string; type: string; id: number } {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as { protocol?: unknown }).protocol === DECODE_WORKER_PROTOCOL &&
    typeof (value as { id?: unknown }).id === "number"
  );
}

export class DecodeAbortedError extends Error {
  public constructor() {
    super("The frame decode was cancelled.");
    this.name = "AbortError";
  }
}

/** A FrameDecoder whose decodes run in a worker reached through `port`. */
export function createWorkerFrameDecoder<Frame>(
  port: MessagePortLike,
  release?: (frame: Frame) => void,
): FrameDecoder<Frame> & { dispose(): void } {
  let nextId = 1;
  const waiting = new Map<number, { resolve(frame: Frame): void; reject(error: Error): void }>();

  const onMessage = (event: { data: unknown }) => {
    const message = event.data;
    if (!isProtocolMessage(message)) return;
    const entry = waiting.get(message.id);
    const response = message as DecodeWorkerResponse<Frame>;
    if (entry === undefined) {
      // Answer to a cancelled request: free the frame.
      if (response.type === "frame") release?.(response.frame);
      return;
    }
    waiting.delete(message.id);
    if (response.type === "frame") entry.resolve(response.frame);
    else entry.reject(new Error(response.message));
  };
  port.addEventListener("message", onMessage);
  port.start?.();

  return {
    decode(assetId, sourceTimeUs, signal) {
      if (signal.aborted) return Promise.reject(new DecodeAbortedError());
      const id = nextId++;
      return new Promise<Frame>((resolve, reject) => {
        waiting.set(id, { resolve, reject });
        signal.addEventListener(
          "abort",
          () => {
            if (!waiting.delete(id)) return;
            port.postMessage({ protocol: DECODE_WORKER_PROTOCOL, type: "cancel", id });
            reject(new DecodeAbortedError());
          },
          { once: true },
        );
        port.postMessage({
          protocol: DECODE_WORKER_PROTOCOL,
          type: "decode",
          id,
          assetId,
          sourceTimeUs,
        } satisfies DecodeWorkerRequest);
      });
    },
    ...(release === undefined ? {} : { release }),
    dispose() {
      port.removeEventListener("message", onMessage);
      for (const entry of waiting.values()) entry.reject(new DecodeAbortedError());
      waiting.clear();
    },
  };
}

/**
 * Worker side: answers decode requests from `port` with `decoder`. `transferOf` lists
 * the transferable parts of a frame.
 */
export function serveFrameDecoder<Frame>(
  port: MessagePortLike,
  decoder: FrameDecoder<Frame>,
  transferOf: (frame: Frame) => Transferable[] = () => [],
): () => void {
  const running = new Map<number, AbortController>();
  const onMessage = (event: { data: unknown }) => {
    const message = event.data;
    if (!isProtocolMessage(message)) return;
    const request = message as DecodeWorkerRequest;
    if (request.type === "cancel") {
      running.get(request.id)?.abort();
      running.delete(request.id);
      return;
    }
    if (request.type !== "decode") return;
    const controller = new AbortController();
    running.set(request.id, controller);
    decoder.decode(request.assetId, request.sourceTimeUs, controller.signal).then(
      (frame) => {
        if (!running.delete(request.id)) {
          decoder.release?.(frame);
          return;
        }
        port.postMessage(
          { protocol: DECODE_WORKER_PROTOCOL, type: "frame", id: request.id, frame },
          transferOf(frame),
        );
      },
      (error: unknown) => {
        if (!running.delete(request.id)) return;
        port.postMessage({
          protocol: DECODE_WORKER_PROTOCOL,
          type: "error",
          id: request.id,
          message: error instanceof Error ? error.message : "The frame could not be decoded.",
        });
      },
    );
  };
  port.addEventListener("message", onMessage);
  port.start?.();
  return () => {
    port.removeEventListener("message", onMessage);
    for (const controller of running.values()) controller.abort();
    running.clear();
  };
}
