import { createReadStream } from "node:fs";

/**
 * Waveform peaks in the audiowaveform JSON layout (version 2): for each pixel, the
 * minimum and maximum 16-bit sample of `samples_per_pixel` mono samples. Preview and the
 * Timeline draw waveforms from this file without decoding the source.
 */
export interface WaveformPeaksFile {
  readonly version: 2;
  readonly channels: 1;
  readonly sample_rate: number;
  readonly samples_per_pixel: number;
  readonly bits: 16;
  /** Number of pixels; `data` holds two values per pixel. */
  readonly length: number;
  readonly data: number[];
}

/** Incrementally folds signed 16-bit little-endian mono PCM into min/max peaks. */
export class WaveformPeakAccumulator {
  readonly #samplesPerPixel: number;
  readonly #data: number[] = [];
  #carry: number | null = null;
  #count = 0;
  #min = 0;
  #max = 0;

  public constructor(samplesPerPixel: number) {
    if (!Number.isSafeInteger(samplesPerPixel) || samplesPerPixel <= 0) {
      throw new RangeError("samplesPerPixel must be a positive integer.");
    }
    this.#samplesPerPixel = samplesPerPixel;
  }

  public push(chunk: Uint8Array): void {
    let offset = 0;
    if (this.#carry !== null && chunk.length > 0) {
      this.#add(toInt16(this.#carry | ((chunk[0] ?? 0) << 8)));
      this.#carry = null;
      offset = 1;
    }
    for (; offset + 1 < chunk.length; offset += 2) {
      this.#add(toInt16((chunk[offset] ?? 0) | ((chunk[offset + 1] ?? 0) << 8)));
    }
    if (offset < chunk.length) {
      this.#carry = chunk[offset] ?? 0;
    }
  }

  /** Returns the peaks, including a final partial pixel. A trailing odd byte is dropped. */
  public finish(sampleRate: number): WaveformPeaksFile {
    if (this.#count > 0) {
      this.#data.push(this.#min, this.#max);
      this.#count = 0;
    }
    return {
      version: 2,
      channels: 1,
      sample_rate: sampleRate,
      samples_per_pixel: this.#samplesPerPixel,
      bits: 16,
      length: this.#data.length / 2,
      data: [...this.#data],
    };
  }

  #add(sample: number): void {
    if (this.#count === 0) {
      this.#min = sample;
      this.#max = sample;
    } else {
      if (sample < this.#min) this.#min = sample;
      if (sample > this.#max) this.#max = sample;
    }
    this.#count += 1;
    if (this.#count === this.#samplesPerPixel) {
      this.#data.push(this.#min, this.#max);
      this.#count = 0;
    }
  }
}

function toInt16(value: number): number {
  return value >= 0x8000 ? value - 0x10000 : value;
}

/** Streams a raw s16le file through a WaveformPeakAccumulator. */
export async function computeWaveformPeaks(
  rawPath: string,
  sampleRate: number,
  samplesPerPixel: number,
  signal?: AbortSignal,
): Promise<WaveformPeaksFile> {
  const accumulator = new WaveformPeakAccumulator(samplesPerPixel);
  const stream = createReadStream(rawPath, signal === undefined ? {} : { signal });
  for await (const chunk of stream) {
    accumulator.push(chunk as Buffer);
  }
  return accumulator.finish(sampleRate);
}
