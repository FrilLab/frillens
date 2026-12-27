import { MAX_GLB_JSON_BYTES } from "../wasm/glb";

/** Largest self-contained GLB handed to the detail view. */
export const MAX_RENDER_GLB_BYTES = 28 * 1024 * 1024;

const align = (length: number) => Math.ceil(length / 4) * 4;

/** Allocate one GLB with an empty BIN chunk for the caller to fill. */
export function allocateGlb(
  model: Record<string, unknown>,
  binLength: number,
  maxBytes: number,
) {
  const json = new TextEncoder().encode(JSON.stringify(model));
  const jsonLength = align(json.length);
  const binSize = align(binLength);
  const total = 28 + jsonLength + binSize;
  if (jsonLength > MAX_GLB_JSON_BYTES || total > maxBytes)
    throw new RangeError("GLB assembly budget");
  const bytes = new Uint8Array(total);
  const view = new DataView(bytes.buffer);
  view.setUint32(0, 0x46546c67, true);
  view.setUint32(4, 2, true);
  view.setUint32(8, total, true);
  view.setUint32(12, jsonLength, true);
  view.setUint32(16, 0x4e4f534a, true);
  bytes.fill(32, 20, 20 + jsonLength);
  bytes.set(json, 20);
  view.setUint32(20 + jsonLength, binSize, true);
  view.setUint32(24 + jsonLength, 0x004e4942, true);
  return { bytes, bin: bytes.subarray(28 + jsonLength) };
}
