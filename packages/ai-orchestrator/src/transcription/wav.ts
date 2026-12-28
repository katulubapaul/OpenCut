/*
 * Minimal WAV handling for transcription audio: 16-bit PCM written by FFmpeg's
 * audio-extraction job. Chunks are cut on sample boundaries and re-wrapped as complete
 * WAV files.
 */

export interface WavLayout {
  readonly sampleRate: number;
  readonly channels: number;
  readonly bitsPerSample: number;
  /** Byte offset of the first sample. */
  readonly dataOffset: number;
  readonly dataLength: number;
}

export class WavFormatError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "WavFormatError";
  }
}

/** Parses the RIFF header from the start of a file (the first 4 KiB is enough for FFmpeg output). */
export function parseWavHeader(header: Uint8Array, fileSize: number): WavLayout {
  const view = new DataView(header.buffer, header.byteOffset, header.byteLength);
  const ascii = (offset: number) => String.fromCharCode(...header.subarray(offset, offset + 4));
  if (header.byteLength < 12 || ascii(0) !== "RIFF" || ascii(8) !== "WAVE") {
    throw new WavFormatError("The extracted audio is not a WAV file.");
  }
  let offset = 12;
  let format: { sampleRate: number; channels: number; bitsPerSample: number } | null = null;
  while (offset + 8 <= header.byteLength) {
    const id = ascii(offset);
    const size = view.getUint32(offset + 4, true);
    const body = offset + 8;
    if (id === "fmt ") {
      if (body + 16 > header.byteLength) break;
      const audioFormat = view.getUint16(body, true);
      if (audioFormat !== 1 && audioFormat !== 0xfffe) {
        throw new WavFormatError("The extracted audio is not PCM.");
      }
      format = {
        channels: view.getUint16(body + 2, true),
        sampleRate: view.getUint32(body + 4, true),
        bitsPerSample: view.getUint16(body + 14, true),
      };
    } else if (id === "data") {
      if (format === null) throw new WavFormatError("The WAV file has no format chunk.");
      if (format.bitsPerSample !== 16 || format.channels < 1 || format.sampleRate < 1) {
        throw new WavFormatError("The extracted audio is not 16-bit PCM.");
      }
      // FFmpeg may write 0xFFFFFFFF or 0 when streaming; use the file size then.
      const available = Math.max(0, fileSize - body);
      const dataLength = size === 0 || size === 0xffffffff ? available : Math.min(size, available);
      return { ...format, dataOffset: body, dataLength };
    }
    offset = body + size + (size % 2);
  }
  throw new WavFormatError("The WAV file has no audio data.");
}

/** Byte range of the samples covering [startUs, endUs). */
export function sampleByteRange(
  layout: WavLayout,
  startUs: number,
  endUs: number,
): { readonly start: number; readonly length: number } {
  const frameBytes = layout.channels * 2;
  const totalFrames = Math.floor(layout.dataLength / frameBytes);
  const frameAt = (us: number) =>
    Math.min(totalFrames, Math.max(0, Math.round((us * layout.sampleRate) / 1_000_000)));
  const first = frameAt(startUs);
  const last = frameAt(endUs);
  return {
    start: layout.dataOffset + first * frameBytes,
    length: Math.max(0, last - first) * frameBytes,
  };
}

/** Wraps raw 16-bit PCM in a 44-byte WAV header. */
export function wrapPcm16(samples: Uint8Array, sampleRate: number, channels: number): Uint8Array {
  const out = new Uint8Array(44 + samples.byteLength);
  const view = new DataView(out.buffer);
  const write = (offset: number, text: string) => {
    for (let index = 0; index < text.length; index += 1)
      out[offset + index] = text.charCodeAt(index);
  };
  write(0, "RIFF");
  view.setUint32(4, 36 + samples.byteLength, true);
  write(8, "WAVE");
  write(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, channels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * channels * 2, true);
  view.setUint16(32, channels * 2, true);
  view.setUint16(34, 16, true);
  write(36, "data");
  view.setUint32(40, samples.byteLength, true);
  out.set(samples, 44);
  return out;
}
