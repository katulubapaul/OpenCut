/*
 * Reads the characters a TrueType or OpenType font can draw, from its `cmap` table
 * (subtable formats 4 and 12). Used to warn before export when text has characters the
 * chosen font lacks (they would otherwise be drawn as empty boxes).
 */

export class FontParseError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "FontParseError";
  }
}

/** Code point ranges [first, last], inclusive. */
export type CodePointRanges = readonly (readonly [number, number])[];

function tableOffset(view: DataView, tag: string): number {
  if (view.byteLength < 12) throw new FontParseError("The font file is too short.");
  const tables = view.getUint16(4);
  for (let index = 0; index < tables; index += 1) {
    const record = 12 + index * 16;
    if (record + 16 > view.byteLength) break;
    const name = String.fromCharCode(
      view.getUint8(record),
      view.getUint8(record + 1),
      view.getUint8(record + 2),
      view.getUint8(record + 3),
    );
    if (name === tag) return view.getUint32(record + 8);
  }
  throw new FontParseError(`The font has no ${tag} table.`);
}

function format4(view: DataView, offset: number): [number, number][] {
  const segments = view.getUint16(offset + 6) / 2;
  const ends = offset + 14;
  const starts = ends + segments * 2 + 2;
  const deltas = starts + segments * 2;
  const rangeOffsets = deltas + segments * 2;
  const ranges: [number, number][] = [];
  for (let index = 0; index < segments; index += 1) {
    const end = view.getUint16(ends + index * 2);
    const start = view.getUint16(starts + index * 2);
    if (start === 0xffff) continue;
    const delta = view.getInt16(deltas + index * 2);
    const rangeOffset = view.getUint16(rangeOffsets + index * 2);
    if (rangeOffset === 0) {
      // Every code point maps to a glyph except one that lands on glyph 0.
      for (let code = start; code <= end; code += 1) {
        if (((code + delta) & 0xffff) !== 0) push(ranges, code);
      }
    } else {
      for (let code = start; code <= end; code += 1) {
        const at = rangeOffsets + index * 2 + rangeOffset + (code - start) * 2;
        if (at + 2 > view.byteLength) break;
        const glyph = view.getUint16(at);
        if (glyph !== 0) push(ranges, code);
      }
    }
  }
  return ranges;
}

function format12(view: DataView, offset: number): [number, number][] {
  const groups = view.getUint32(offset + 12);
  const ranges: [number, number][] = [];
  for (let index = 0; index < groups; index += 1) {
    const group = offset + 16 + index * 12;
    const start = view.getUint32(group);
    const end = view.getUint32(group + 4);
    const glyph = view.getUint32(group + 8);
    // A group starting at glyph 0 maps its first code point to "missing".
    ranges.push([glyph === 0 ? start + 1 : start, end]);
  }
  return ranges.filter(([start, end]) => start <= end);
}

function push(ranges: [number, number][], code: number): void {
  const last = ranges.at(-1);
  if (last !== undefined && last[1] === code - 1) last[1] = code;
  else ranges.push([code, code]);
}

/** The code points a font file covers. */
export function fontCoverage(bytes: Uint8Array): CodePointRanges {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const cmap = tableOffset(view, "cmap");
  const subtables = view.getUint16(cmap + 2);
  let best: { format: number; offset: number } | null = null;
  for (let index = 0; index < subtables; index += 1) {
    const record = cmap + 4 + index * 8;
    const platform = view.getUint16(record);
    const encoding = view.getUint16(record + 2);
    const offset = cmap + view.getUint32(record + 4);
    const unicode = platform === 0 || (platform === 3 && (encoding === 1 || encoding === 10));
    if (!unicode) continue;
    const format = view.getUint16(offset);
    if (format === 12 && best?.format !== 12) best = { format, offset };
    else if (format === 4 && best === null) best = { format, offset };
  }
  if (best === null) throw new FontParseError("The font has no Unicode character map.");
  return best.format === 12 ? format12(view, best.offset) : format4(view, best.offset);
}

export function covers(ranges: CodePointRanges, codePoint: number): boolean {
  let low = 0;
  let high = ranges.length - 1;
  while (low <= high) {
    const middle = (low + high) >> 1;
    const range = ranges[middle];
    if (range === undefined) return false;
    if (codePoint < range[0]) high = middle - 1;
    else if (codePoint > range[1]) low = middle + 1;
    else return true;
  }
  return false;
}

/** Characters of `text` the font cannot draw, once each, in order. Spacing is ignored. */
export function missingCharacters(text: string, ranges: CodePointRanges): string[] {
  const missing = new Set<string>();
  for (const character of text) {
    if (/\s/u.test(character)) continue;
    const code = character.codePointAt(0);
    if (code !== undefined && !covers(ranges, code)) missing.add(character);
  }
  return [...missing];
}
