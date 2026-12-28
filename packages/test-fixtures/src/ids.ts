export function createDeterministicIdFactory(seed = "fixture"): (prefix?: string) => string {
  let sequence = 0;
  return (prefix = "id") => `${prefix}-${seed}-${String(sequence++).padStart(4, "0")}`;
}

export function deterministicFingerprint(bytes: Uint8Array): string {
  let hash = 0x811c9dc5;
  for (const byte of bytes) {
    hash ^= byte;
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return `fixture-fnv1a-${hash.toString(16).padStart(8, "0")}`;
}
