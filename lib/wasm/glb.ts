import { BINARY_CHUNK_BYTES, blobSource } from "../assets/binary-source";
import type { GlbRangeSample } from "../assets/glb-range";
import { loadCore } from "./loader";

/** GLB 2.0 header totalLength is an unsigned 32-bit integer (max ~4 GiB). */
export const MAX_GLB_CONTAINER_BYTES = 0xffffffff;
export const MAX_GLB_JSON_BYTES = 2 * BINARY_CHUNK_BYTES;

export async function glbHeaders(blob: Blob, signal: AbortSignal) {
  if (blob.size > MAX_GLB_CONTAINER_BYTES) throw new RangeError("GLB size");
  const core = await loadCore();
  const source = blobSource(blob);
  const layout = new core.GlbHeaders(
    await source.read(0, 12, signal),
    blob.size,
  );
  try {
    let offset = 12;
    let jsonLength = 0;
    let binLength: number | null = null;
    let binOffset: number | null = null;
    while (!layout.finished()) {
      const header = await source.read(offset, 8, signal);
      const next = layout.chunk(header);
      const length = next - offset - 8;
      if (offset === 12) jsonLength = length;
      else if (new DataView(header.buffer).getUint32(4, true) === 0x004e4942) {
        binLength = length;
        binOffset = offset + 8;
      }
      offset = next;
    }
    return { jsonLength, binLength, binOffset };
  } finally {
    layout.free();
  }
}

export async function readGlbMetadata(blob: Blob, signal: AbortSignal) {
  const { jsonLength, binLength, binOffset } = await glbHeaders(blob, signal);
  if (jsonLength === 0 || jsonLength > MAX_GLB_JSON_BYTES)
    throw new RangeError("GLB JSON size");
  const source = blobSource(blob);
  const jsonBytes = new Uint8Array(jsonLength);
  for (let offset = 0; offset < jsonLength; offset += BINARY_CHUNK_BYTES) {
    jsonBytes.set(
      await source.read(
        20 + offset,
        Math.min(BINARY_CHUNK_BYTES, jsonLength - offset),
        signal,
      ),
      offset,
    );
  }
  return { jsonBytes, binLength, binOffset };
}

export async function verifySampledGlb(
  sample: GlbRangeSample,
  signal: AbortSignal,
) {
  const { size, prefix, headers, json, prefixOnly } = sample;
  if (
    !Number.isSafeInteger(size) ||
    size > MAX_GLB_CONTAINER_BYTES ||
    !(prefix instanceof Uint8Array) ||
    prefix.length !== 12 ||
    !Array.isArray(headers) ||
    headers.length > 32 ||
    (prefixOnly === true && headers.length !== 1) ||
    !(json instanceof Uint8Array) ||
    !json.length ||
    json.length > MAX_GLB_JSON_BYTES
  )
    throw new RangeError("GLB metadata sample");
  const core = await loadCore();
  signal.throwIfAborted();
  const layout = new core.GlbHeaders(prefix, size);
  let offset = 12;
  let binLength: number | null = null;
  try {
    for (const header of headers) {
      if (
        !(header instanceof Uint8Array) ||
        header.length !== 8 ||
        layout.finished()
      )
        throw new Error("GLB chunk");
      const next = layout.chunk(header);
      const length = next - offset - 8;
      if (offset === 12 && length !== json.length)
        throw new Error("GLB JSON length");
      if (
        new DataView(
          header.buffer,
          header.byteOffset,
          header.byteLength,
        ).getUint32(4, true) === 0x004e4942
      )
        binLength = length;
      offset = next;
    }
    if (prefixOnly === true) {
      return {
        jsonBytes: json,
        binLength: { maxUnobservedBinBytes: Math.max(0, size - offset - 8) },
      };
    }
    if (!layout.finished()) throw new Error("GLB incomplete");
    return { jsonBytes: json, binLength };
  } finally {
    layout.free();
  }
}

/** Acquire the bounded value validator once per staged geometry scan. */
export async function loadGlbValueValidator() {
  const core = await loadCore();
  return core.validate_glb_values;
}
