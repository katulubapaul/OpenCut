/*
 * Microphone recording for voice-overs, with the browser's MediaRecorder. The editor
 * uses this through `MicrophoneAccess`, so tests can stand in for the microphone.
 */

export interface MicrophoneSession {
  /** Stops recording and resolves with the recorded sound. */
  stop(): Promise<Blob>;
  /** Stops recording and throws the sound away. */
  cancel(): void;
  /** The input level now, 0 (silence) to 1 (loudest), for a level meter. */
  level(): number;
}

export interface MicrophoneAccess {
  /** True when this browser can record sound. */
  readonly supported: boolean;
  /** Asks for the microphone (the browser may ask the person) and starts recording. */
  start(): Promise<MicrophoneSession>;
}

/** Why recording could not start, in plain language. */
export class MicrophoneError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "MicrophoneError";
  }
}

/** Formats the Local Service accepts, in order of preference. */
const RECORDING_TYPES = ["audio/webm;codecs=opus", "audio/ogg;codecs=opus", "audio/webm"];

function explain(error: unknown): MicrophoneError {
  const name = error instanceof Error ? error.name : "";
  if (name === "NotAllowedError" || name === "SecurityError") {
    return new MicrophoneError(
      "OpenCut is not allowed to use the microphone. Allow microphone access for OpenCut in your browser or system settings, then try again.",
    );
  }
  if (name === "NotFoundError" || name === "OverconstrainedError") {
    return new MicrophoneError("No microphone was found. Connect one, then try again.");
  }
  if (name === "NotReadableError" || name === "AbortError") {
    return new MicrophoneError(
      "The microphone could not be started. Another app may be using it; close that app, then try again.",
    );
  }
  return new MicrophoneError("Recording could not start. Try again.");
}

export function browserMicrophone(scope: Window & typeof globalThis = window): MicrophoneAccess {
  const recorderType =
    typeof scope.MediaRecorder === "function"
      ? RECORDING_TYPES.find((type) => scope.MediaRecorder.isTypeSupported(type))
      : undefined;
  const supported =
    recorderType !== undefined && typeof scope.navigator.mediaDevices?.getUserMedia === "function";
  return {
    supported,
    async start() {
      if (!supported || recorderType === undefined) {
        throw new MicrophoneError("This browser cannot record sound.");
      }
      let stream: MediaStream;
      try {
        stream = await scope.navigator.mediaDevices.getUserMedia({
          audio: { echoCancellation: true, noiseSuppression: true },
          video: false,
        });
      } catch (error) {
        throw explain(error);
      }
      const recorder = new scope.MediaRecorder(stream, { mimeType: recorderType });
      const chunks: Blob[] = [];
      recorder.addEventListener("dataavailable", (event) => {
        if (event.data.size > 0) chunks.push(event.data);
      });

      // A level meter, so the person can see the microphone is working.
      let context: AudioContext | null = null;
      let analyser: AnalyserNode | null = null;
      try {
        context = new scope.AudioContext();
        analyser = context.createAnalyser();
        analyser.fftSize = 1024;
        context.createMediaStreamSource(stream).connect(analyser);
      } catch {
        analyser = null;
      }
      const samples = new Float32Array(1024);

      const release = () => {
        for (const track of stream.getTracks()) track.stop();
        void context?.close().catch(() => undefined);
      };
      // Data is collected every second, so a long recording is not held in one piece.
      recorder.start(1_000);
      return {
        level() {
          if (analyser === null) return 0;
          analyser.getFloatTimeDomainData(samples);
          let sum = 0;
          for (const sample of samples) sum += sample * sample;
          // Speech sits around 0.05 to 0.3 RMS; shown on a scale that makes it visible.
          return Math.min(1, Math.sqrt(sum / samples.length) * 4);
        },
        cancel() {
          if (recorder.state !== "inactive") recorder.stop();
          release();
        },
        stop() {
          return new Promise<Blob>((resolve) => {
            recorder.addEventListener(
              "stop",
              () => {
                release();
                resolve(new Blob(chunks, { type: recorderType.split(";")[0] ?? "audio/webm" }));
              },
              { once: true },
            );
            recorder.stop();
          });
        },
      };
    },
  };
}
