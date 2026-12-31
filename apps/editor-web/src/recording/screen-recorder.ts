/*
 * Screen recording for tutorials, with the browser's screen capture and MediaRecorder.
 *
 * The screen (or one window or tab) is recorded with the microphone and, where the
 * browser offers it, the computer's own sound, mixed into one track. The webcam, when
 * chosen, is recorded at the same time into a second file, so it can be placed and sized
 * on its own (for example in a corner of the screen recording).
 *
 * Starting has two steps. `prepare` asks for the screen (the browser shows its picker; it
 * must be called straight from a click), then for the camera and microphone. `begin`
 * starts recording, so the editor can show a countdown in between. The editor uses this
 * through `ScreenRecorderAccess`, so tests can stand in for the browser.
 */

export interface ScreenRecordingOptions {
  readonly camera: boolean;
  readonly microphone: boolean;
  /** The computer's own sound (system audio), where the browser can capture it. */
  readonly computerSound: boolean;
}

export interface ScreenRecordingResult {
  readonly screen: Blob;
  /** The webcam recording, or null without a camera. */
  readonly camera: Blob | null;
}

export interface ScreenRecordingSession {
  /** What is actually recorded: the browser may not capture the computer's sound. */
  readonly sources: {
    readonly camera: boolean;
    readonly microphone: boolean;
    readonly computerSound: boolean;
  };
  /** The webcam's live picture, for a preview while recording, or null. */
  readonly cameraStream: MediaStream | null;
  /** Starts recording. */
  begin(): void;
  /** Stops recording and resolves with the files. */
  stop(): Promise<ScreenRecordingResult>;
  /** Stops and throws everything away. */
  cancel(): void;
  /** The microphone level now, 0 to 1, for a level meter. */
  level(): number;
  /** Called once when the person stops sharing with the browser's own button. */
  onEnded(listener: () => void): void;
}

export interface ScreenRecorderAccess {
  /** True when this browser can record the screen. */
  readonly supported: boolean;
  prepare(options: ScreenRecordingOptions): Promise<ScreenRecordingSession>;
}

/** Why recording could not start, in plain language. */
export class ScreenRecordingError extends Error {
  /** True when the person closed the screen picker: not a failure to report loudly. */
  public readonly cancelled: boolean;
  public constructor(message: string, cancelled = false) {
    super(message);
    this.name = "ScreenRecordingError";
    this.cancelled = cancelled;
  }
}

/** Formats the Local Service accepts for screen recordings, in order of preference. */
export const SCREEN_RECORDING_TYPES = [
  "video/webm;codecs=vp9,opus",
  "video/webm;codecs=vp8,opus",
  "video/webm",
];
const CAMERA_RECORDING_TYPES = ["video/webm;codecs=vp9", "video/webm;codecs=vp8", "video/webm"];

/** Bit rates that keep text on a 1080p screen sharp, and a webcam clear. */
const SCREEN_BITS_PER_SECOND = 6_000_000;
const CAMERA_BITS_PER_SECOND = 2_500_000;

function explain(error: unknown, device: "screen" | "camera" | "microphone"): ScreenRecordingError {
  const name = error instanceof Error ? error.name : "";
  const what = { screen: "the screen", camera: "the camera", microphone: "the microphone" }[device];
  if (device === "screen" && (name === "NotAllowedError" || name === "AbortError")) {
    return new ScreenRecordingError("Screen recording was cancelled.", true);
  }
  if (name === "NotAllowedError" || name === "SecurityError") {
    return new ScreenRecordingError(
      `OpenCut is not allowed to use ${what}. Allow it for OpenCut in your browser or system settings, then try again.`,
    );
  }
  if (name === "NotFoundError" || name === "OverconstrainedError") {
    return new ScreenRecordingError(
      `No ${device} was found. Connect one, or turn it off, then try again.`,
    );
  }
  if (name === "NotReadableError") {
    return new ScreenRecordingError(
      `${what[0]?.toUpperCase() ?? ""}${what.slice(1)} could not be started. Another app may be using it; close that app, then try again.`,
    );
  }
  return new ScreenRecordingError("Screen recording could not start. Try again.");
}

function supportedType(scope: Window & typeof globalThis, types: readonly string[]) {
  return typeof scope.MediaRecorder === "function"
    ? types.find((type) => scope.MediaRecorder.isTypeSupported(type))
    : undefined;
}

/** Records into memory in one-second pieces; `finish` stops and joins them. */
function recordInto(
  scope: Window & typeof globalThis,
  stream: MediaStream,
  mimeType: string,
  videoBitsPerSecond: number,
) {
  const recorder = new scope.MediaRecorder(stream, { mimeType, videoBitsPerSecond });
  const chunks: Blob[] = [];
  recorder.addEventListener("dataavailable", (event) => {
    if (event.data.size > 0) chunks.push(event.data);
  });
  return {
    start: () => recorder.start(1_000),
    finish: () =>
      new Promise<Blob>((resolve) => {
        const done = () =>
          resolve(new Blob(chunks, { type: mimeType.split(";")[0] ?? "video/webm" }));
        if (recorder.state === "inactive") {
          done();
          return;
        }
        recorder.addEventListener("stop", done, { once: true });
        recorder.stop();
      }),
    abort: () => {
      if (recorder.state !== "inactive") recorder.stop();
    },
  };
}

export function browserScreenRecorder(
  scope: Window & typeof globalThis = window,
): ScreenRecorderAccess {
  const screenType = supportedType(scope, SCREEN_RECORDING_TYPES);
  const cameraType = supportedType(scope, CAMERA_RECORDING_TYPES);
  const supported =
    screenType !== undefined && typeof scope.navigator.mediaDevices?.getDisplayMedia === "function";
  return {
    supported,
    async prepare(options) {
      if (!supported || screenType === undefined) {
        throw new ScreenRecordingError("This browser cannot record the screen.");
      }
      const streams: MediaStream[] = [];
      let context: AudioContext | null = null;
      const release = () => {
        for (const stream of streams) for (const track of stream.getTracks()) track.stop();
        void context?.close().catch(() => undefined);
      };

      let display: MediaStream;
      try {
        // Asked first, while the click that started this still counts as the person's.
        display = await scope.navigator.mediaDevices.getDisplayMedia({
          video: { frameRate: { ideal: 30, max: 30 } },
          audio: options.computerSound,
          // Chrome: offer "Share system audio" and keep this tab out of the list.
          ...({
            systemAudio: options.computerSound ? "include" : "exclude",
            selfBrowserSurface: "exclude",
          } as object),
        });
      } catch (error) {
        throw explain(error, "screen");
      }
      streams.push(display);
      try {
        let microphone: MediaStream | null = null;
        if (options.microphone) {
          try {
            microphone = await scope.navigator.mediaDevices.getUserMedia({
              audio: { echoCancellation: true, noiseSuppression: true },
              video: false,
            });
          } catch (error) {
            throw explain(error, "microphone");
          }
          streams.push(microphone);
        }
        let camera: MediaStream | null = null;
        if (options.camera) {
          if (cameraType === undefined) {
            throw new ScreenRecordingError("This browser cannot record the camera.");
          }
          try {
            camera = await scope.navigator.mediaDevices.getUserMedia({
              video: { width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30 } },
              audio: false,
            });
          } catch (error) {
            throw explain(error, "camera");
          }
          streams.push(camera);
        }

        // One sound track: the microphone and the computer's sound, mixed.
        const sounds = [...display.getAudioTracks(), ...(microphone?.getAudioTracks() ?? [])];
        let analyser: AnalyserNode | null = null;
        const tracks = [...display.getVideoTracks()];
        if (sounds.length > 0) {
          context = new scope.AudioContext();
          const mix = context.createMediaStreamDestination();
          for (const track of sounds) {
            context.createMediaStreamSource(new scope.MediaStream([track])).connect(mix);
          }
          if (microphone !== null) {
            analyser = context.createAnalyser();
            analyser.fftSize = 1024;
            context.createMediaStreamSource(microphone).connect(analyser);
          }
          tracks.push(...mix.stream.getAudioTracks());
        }
        const screenRecording = recordInto(
          scope,
          new scope.MediaStream(tracks),
          screenType,
          SCREEN_BITS_PER_SECOND,
        );
        const cameraRecording =
          camera === null || cameraType === undefined
            ? null
            : recordInto(scope, camera, cameraType, CAMERA_BITS_PER_SECOND);

        const samples = new Float32Array(1024);
        const ended: (() => void)[] = [];
        display.getVideoTracks()[0]?.addEventListener("ended", () => {
          for (const listener of ended.splice(0)) listener();
        });
        return {
          sources: {
            camera: camera !== null,
            microphone: microphone !== null,
            computerSound: display.getAudioTracks().length > 0,
          },
          cameraStream: camera,
          begin() {
            void context?.resume().catch(() => undefined);
            screenRecording.start();
            cameraRecording?.start();
          },
          async stop() {
            const [screen, cameraBlob] = await Promise.all([
              screenRecording.finish(),
              cameraRecording?.finish() ?? Promise.resolve(null),
            ]);
            release();
            return { screen, camera: cameraBlob };
          },
          cancel() {
            screenRecording.abort();
            cameraRecording?.abort();
            release();
          },
          level() {
            if (analyser === null) return 0;
            analyser.getFloatTimeDomainData(samples);
            let sum = 0;
            for (const sample of samples) sum += sample * sample;
            return Math.min(1, Math.sqrt(sum / samples.length) * 4);
          },
          onEnded(listener) {
            ended.push(listener);
          },
        };
      } catch (error) {
        release();
        throw error;
      }
    },
  };
}
