import type { ModelDetails } from "../../types/model";
import { loadGlbValueValidator } from "../wasm/glb";
import { BINARY_CHUNK_BYTES } from "./binary-source";
import { collection, nonNegSafeInt, object } from "./model-container";

const MAX_SCAN_BYTES = 64 * BINARY_CHUNK_BYTES;
const MAX_SCAN_READS = 4096;
type Coverage = NonNullable<ModelDetails["geometryPayload"]>;

/** Scan supported embedded POSITION/index accessors, not compressed geometry,
 * sparse overrides, texture pixels, or every other accessor semantic.
 * Metadata layout was checked by inspectModel before this function runs.
 */
export async function inspectGlbGeometryPayload(
  file: Blob,
  model: Record<string, unknown>,
  binOffset: number | null,
  binLength: number | null,
  signal: AbortSignal,
  options?: {
    /** Read every supported value of a user-opened model. */
    complete?: boolean | undefined;
    progress?: ((completed: number, total: number) => void) | undefined;
  },
): Promise<Coverage> {
  if (binOffset === null || binLength === null) return "partial";
  // Twice the file covers every value once. Overlapping accessors cannot make
  // the same bytes be read without end.
  const maxBytes = options?.complete
    ? Math.max(MAX_SCAN_BYTES, binLength * 2)
    : MAX_SCAN_BYTES;
  const maxReads = options?.complete ? 16 * MAX_SCAN_READS : MAX_SCAN_READS;
  const accessors = collection(model.accessors);
  const views = collection(model.bufferViews);
  const buffers = collection(model.buffers);
  if (buffers.length !== 1 || object(buffers[0]).uri !== undefined)
    return "partial";
  const startOfBin = binOffset;
  const lengthOfBin = binLength;
  const validate = await loadGlbValueValidator();
  signal.throwIfAborted();
  const scanned = new Set<string>();
  let bytesRead = 0;
  let reads = 0;
  let partial = false;
  let checked = 0;

  async function scan(
    index: number,
    position: boolean,
    limit: number,
  ): Promise<Coverage> {
    const key = `${index}:${position}:${limit}`;
    if (scanned.has(key)) return "checked";
    const acc = object(accessors[index]);
    const component = nonNegSafeInt(acc.componentType);
    const width = position
      ? component === 5126 && acc.type === "VEC3"
        ? 12
        : 0
      : acc.type !== "SCALAR"
        ? 0
        : component === 5121
          ? 1
          : component === 5123
            ? 2
            : component === 5125
              ? 4
              : 0;
    if (
      !width ||
      acc.sparse !== undefined ||
      acc.bufferView === undefined ||
      limit > 0xffffffff
    )
      return "partial";
    const view = object(views[nonNegSafeInt(acc.bufferView)]);
    if (view.buffer !== 0 || view.extensions !== undefined) return "partial";
    const offset = nonNegSafeInt(view.byteOffset, 0);
    const viewLength = nonNegSafeInt(view.byteLength);
    const start = nonNegSafeInt(acc.byteOffset, 0);
    const stride = nonNegSafeInt(view.byteStride, width);
    const count = nonNegSafeInt(acc.count);
    if (
      !count ||
      stride < width ||
      stride > 252 ||
      offset > lengthOfBin ||
      viewLength > lengthOfBin - offset ||
      start > viewLength ||
      count - 1 > Math.floor((viewLength - start - width) / stride)
    )
      return "invalid";
    const perChunk = Math.floor((BINARY_CHUNK_BYTES - width) / stride) + 1;
    for (let at = 0; at < count; at += perChunk) {
      signal.throwIfAborted();
      const entries = Math.min(perChunk, count - at);
      const length = (entries - 1) * stride + width;
      if (bytesRead + length > maxBytes || reads >= maxReads) return "partial";
      const absolute = startOfBin + offset + start + at * stride;
      const bytes = new Uint8Array(
        await file.slice(absolute, absolute + length).arrayBuffer(),
      );
      signal.throwIfAborted();
      bytesRead += length;
      reads++;
      options?.progress?.(Math.min(bytesRead, lengthOfBin), lengthOfBin);
      if (
        bytes.length !== length ||
        !validate(bytes, stride, entries, component, limit)
      )
        return "invalid";
    }
    scanned.add(key);
    checked++;
    return "checked";
  }

  for (const raw of collection(model.meshes)) {
    for (const entry of collection(object(raw).primitives)) {
      signal.throwIfAborted();
      const primitive = object(entry);
      if (primitive.extensions !== undefined) {
        partial = true;
        continue;
      }
      const position = object(primitive.attributes).POSITION;
      if (typeof position !== "number") {
        partial = true;
        continue;
      }
      const count = nonNegSafeInt(object(accessors[position]).count);
      const results = [await scan(position, true, 0)];
      if (typeof primitive.indices === "number")
        results.push(await scan(primitive.indices, false, count));
      if (results.includes("invalid")) return "invalid";
      if (results.includes("partial")) partial = true;
      if (bytesRead >= maxBytes || reads >= maxReads) return "partial";
    }
  }
  return partial || !checked ? "partial" : "checked";
}
