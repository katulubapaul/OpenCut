import { deterministicFingerprint } from "./ids.js";
import type { AssetKind, FixtureMediaProbe } from "./types.js";

export interface DeterministicMediaFixture {
  readonly name: string;
  readonly mimeType: string;
  readonly kind: AssetKind;
  readonly bytes: Uint8Array;
  readonly fingerprint: string;
  readonly expectedProbe: FixtureMediaProbe;
}

function writeAscii(target: Uint8Array, offset: number, value: string): void {
  for (let index = 0; index < value.length; index += 1) {
    target[offset + index] = value.charCodeAt(index);
  }
}

function writeUint16Le(target: Uint8Array, offset: number, value: number): void {
  target[offset] = value & 0xff;
  target[offset + 1] = (value >>> 8) & 0xff;
}

function writeUint32Le(target: Uint8Array, offset: number, value: number): void {
  target[offset] = value & 0xff;
  target[offset + 1] = (value >>> 8) & 0xff;
  target[offset + 2] = (value >>> 16) & 0xff;
  target[offset + 3] = (value >>> 24) & 0xff;
}

/** Creates a byte-stable mono PCM WAV containing a repeating square wave. */
export function createPcmWavBytes(
  options: {
    durationMs?: number;
    sampleRate?: number;
    frequencyHz?: number;
  } = {},
): Uint8Array {
  const durationMs = options.durationMs ?? 250;
  const sampleRate = options.sampleRate ?? 8_000;
  const frequencyHz = options.frequencyHz ?? 440;
  const sampleCount = Math.floor((durationMs * sampleRate) / 1_000);
  const dataLength = sampleCount * 2;
  const bytes = new Uint8Array(44 + dataLength);

  writeAscii(bytes, 0, "RIFF");
  writeUint32Le(bytes, 4, 36 + dataLength);
  writeAscii(bytes, 8, "WAVEfmt ");
  writeUint32Le(bytes, 16, 16);
  writeUint16Le(bytes, 20, 1);
  writeUint16Le(bytes, 22, 1);
  writeUint32Le(bytes, 24, sampleRate);
  writeUint32Le(bytes, 28, sampleRate * 2);
  writeUint16Le(bytes, 32, 2);
  writeUint16Le(bytes, 34, 16);
  writeAscii(bytes, 36, "data");
  writeUint32Le(bytes, 40, dataLength);

  const period = sampleRate / frequencyHz;
  for (let sample = 0; sample < sampleCount; sample += 1) {
    const value = sample % period < period / 2 ? 8_192 : -8_192;
    writeUint16Le(bytes, 44 + sample * 2, value & 0xffff);
  }
  return bytes;
}

/** Creates a byte-stable PPM image, decodable without native image libraries. */
export function createPpmBytes(width: number, height: number): Uint8Array {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    throw new RangeError("PPM dimensions must be positive integers");
  }
  const header = new TextEncoder().encode(`P6\n${width} ${height}\n255\n`);
  const pixels = new Uint8Array(width * height * 3);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const offset = (y * width + x) * 3;
      pixels[offset] = (x * 17 + y * 3) & 0xff;
      pixels[offset + 1] = (x * 5 + y * 19) & 0xff;
      pixels[offset + 2] = (x * 11 + y * 7) & 0xff;
    }
  }
  const bytes = new Uint8Array(header.length + pixels.length);
  bytes.set(header);
  bytes.set(pixels, header.length);
  return bytes;
}

function fixture(
  name: string,
  mimeType: string,
  kind: AssetKind,
  bytes: Uint8Array,
  expectedProbe: FixtureMediaProbe,
): DeterministicMediaFixture {
  return Object.freeze({
    name,
    mimeType,
    kind,
    bytes,
    fingerprint: deterministicFingerprint(bytes),
    expectedProbe: Object.freeze({ ...expectedProbe, sizeBytes: bytes.byteLength }),
  });
}

const spokenAudioBytes = createPcmWavBytes();
const youtubeImageBytes = createPpmBytes(160, 90);
const tiktokImageBytes = createPpmBytes(90, 160);

export const MEDIA_FIXTURES = Object.freeze({
  spokenAudio: fixture("spoken-audio.wav", "audio/wav", "audio", spokenAudioBytes, {
    format: "wav",
    durationUs: 250_000,
    sizeBytes: spokenAudioBytes.byteLength,
    streams: [
      {
        index: 0,
        kind: "audio",
        codec: "pcm_s16le",
        durationUs: 250_000,
        width: null,
        height: null,
        frameRate: null,
        sampleRate: 8_000,
        channels: 1,
      },
    ],
  }),
  youtubeImage: fixture("youtube-16x9.ppm", "image/x-portable-pixmap", "image", youtubeImageBytes, {
    format: "ppm",
    durationUs: 5_000_000,
    sizeBytes: youtubeImageBytes.byteLength,
    streams: [
      {
        index: 0,
        kind: "video",
        codec: "ppm",
        durationUs: 5_000_000,
        width: 160,
        height: 90,
        frameRate: null,
        sampleRate: null,
        channels: null,
      },
    ],
  }),
  tiktokImage: fixture("tiktok-9x16.ppm", "image/x-portable-pixmap", "image", tiktokImageBytes, {
    format: "ppm",
    durationUs: 5_000_000,
    sizeBytes: tiktokImageBytes.byteLength,
    streams: [
      {
        index: 0,
        kind: "video",
        codec: "ppm",
        durationUs: 5_000_000,
        width: 90,
        height: 160,
        frameRate: null,
        sampleRate: null,
        channels: null,
      },
    ],
  }),
  corruptVideo: fixture(
    "corrupt-video.mp4",
    "video/mp4",
    "video",
    new TextEncoder().encode("not-an-mp4"),
    {
      format: "unknown",
      durationUs: 0,
      sizeBytes: 0,
      streams: [],
    },
  ),
  unsupportedDocument: fixture(
    "unsupported.xyz",
    "application/octet-stream",
    "document",
    new Uint8Array([0xde, 0xad, 0xbe, 0xef]),
    {
      format: "unsupported",
      durationUs: 0,
      sizeBytes: 4,
      streams: [],
    },
  ),
});

export function cloneFixtureBytes(media: DeterministicMediaFixture): Uint8Array {
  return media.bytes.slice();
}
