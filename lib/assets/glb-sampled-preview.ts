import { reduceStaticPreviewGeometry } from "./glb-preview-geometry";
import type { GlbRangeSample } from "./glb-range";
import { collection, nonNegSafeInt, object } from "./model-container";

export const MAX_SAMPLED_TRIANGLES = 12_000;
const MAX_SAMPLE_READ_BYTES = 64 * 1024 * 1024;
const BLOCK_BYTES = 64 * 1024;

interface ReadBudget {
  bytes: number;
  reads: number;
}

function accessorReader(
  file: Blob,
  accessor: Record<string, unknown>,
  views: unknown[],
  binOffset: number,
  binLength: number,
  elementBytes: number,
  budget: ReadBudget,
  signal: AbortSignal,
) {
  if (accessor.sparse !== undefined || accessor.normalized === true) {
    throw new Error("Unsupported sampled accessor");
  }
  const view = object(views[nonNegSafeInt(accessor.bufferView)]);
  const offset = nonNegSafeInt(view.byteOffset, 0);
  const length = nonNegSafeInt(view.byteLength);
  const start = nonNegSafeInt(accessor.byteOffset, 0);
  const stride = nonNegSafeInt(view.byteStride, elementBytes);
  const count = nonNegSafeInt(accessor.count);
  if (
    view.buffer !== 0 ||
    offset > binLength ||
    length > binLength - offset ||
    start > length ||
    stride < elementBytes ||
    stride > 252 ||
    count === 0 ||
    count - 1 > Math.floor((length - start - elementBytes) / stride)
  ) {
    throw new Error("Invalid sampled accessor");
  }
  const perBlock = Math.floor(BLOCK_BYTES / stride);
  let first = -1;
  let block: DataView | undefined;
  return {
    count,
    async at(index: number) {
      signal.throwIfAborted();
      if (!Number.isSafeInteger(index) || index < 0 || index >= count) {
        throw new Error("Sampled index out of range");
      }
      const blockStart = Math.floor(index / perBlock) * perBlock;
      if (!block || blockStart !== first) {
        const elements = Math.min(perBlock, count - blockStart);
        const bytes = (elements - 1) * stride + elementBytes;
        budget.bytes += bytes;
        budget.reads++;
        if (budget.bytes > MAX_SAMPLE_READ_BYTES || budget.reads > 4096) {
          throw new RangeError("GLB sample read budget");
        }
        const absolute = binOffset + offset + start + blockStart * stride;
        const part = await file.slice(absolute, absolute + bytes).arrayBuffer();
        signal.throwIfAborted();
        if (part.byteLength !== bytes) {
          throw new Error("Truncated sampled accessor");
        }
        block = new DataView(part);
        first = blockStart;
      }
      return { block, offset: (index - first) * stride };
    },
    release() {
      block = undefined;
      first = -1;
    },
  };
}

/** A deterministic subset of original triangles, not a topology-preserving
 * simplifier. Only used for static, uncompressed TRIANGLES after budget failure.
 * Reads are bounded slices of the already staged immutable response.
 */
export async function sampleStaticGlbPreview(
  file: Blob,
  sample: GlbRangeSample,
  signal: AbortSignal,
  maxTriangles = MAX_SAMPLED_TRIANGLES,
): Promise<Blob> {
  signal.throwIfAborted();
  if (
    sample.prefixOnly ||
    sample.size !== file.size ||
    !Number.isSafeInteger(maxTriangles) ||
    maxTriangles < 1 ||
    maxTriangles > MAX_SAMPLED_TRIANGLES
  ) {
    throw new Error("Invalid sampled GLB");
  }
  let binOffset = 12;
  let binLength = 0;
  for (const header of sample.headers) {
    const view = new DataView(header.buffer, header.byteOffset, 8);
    const length = view.getUint32(0, true);
    binOffset += 8;
    if (view.getUint32(4, true) === 0x004e4942) {
      binLength = length;
      break;
    }
    binOffset += length;
  }
  if (!binLength || binOffset + binLength > file.size) {
    throw new Error("Missing sampled GLB binary");
  }
  const model = object(
    JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(sample.json)),
  );
  reduceStaticPreviewGeometry(model);
  const buffers = collection(model.buffers);
  if (buffers.length !== 1 || object(buffers[0]).uri !== undefined) {
    throw new Error("Unsupported sampled buffers");
  }
  const accessors = collection(model.accessors);
  const views = collection(model.bufferViews);
  const meshes = collection(model.meshes);
  const nodes = collection(model.nodes);
  const scenes = collection(model.scenes);
  if (nodes.length > 512 || meshes.length > 256 || scenes.length > 12) {
    throw new RangeError("GLB sampled scene budget");
  }
  const primitives = meshes.flatMap((mesh) =>
    collection(object(mesh).primitives),
  );
  if (!primitives.length || primitives.length > Math.min(256, maxTriangles)) {
    throw new RangeError("GLB sampled primitive budget");
  }
  const budget = { bytes: 0, reads: 0 };
  const plan = primitives.map((raw) => {
    const primitive = object(raw);
    const position = object(
      accessors[nonNegSafeInt(object(primitive.attributes).POSITION)],
    );
    if (
      (primitive.mode !== undefined && primitive.mode !== 4) ||
      position.type !== "VEC3" ||
      position.componentType !== 5126
    ) {
      throw new Error("Unsupported sampled primitive");
    }
    const positions = accessorReader(
      file,
      position,
      views,
      binOffset,
      binLength,
      12,
      budget,
      signal,
    );
    const index =
      primitive.indices === undefined
        ? undefined
        : object(accessors[nonNegSafeInt(primitive.indices)]);
    const width =
      index?.componentType === 5121
        ? 1
        : index?.componentType === 5123
          ? 2
          : index?.componentType === 5125
            ? 4
            : 0;
    if (index && (!width || index.type !== "SCALAR")) {
      throw new Error("Unsupported sampled indices");
    }
    const indices = index
      ? accessorReader(
          file,
          index,
          views,
          binOffset,
          binLength,
          width,
          budget,
          signal,
        )
      : undefined;
    const count = indices?.count ?? positions.count;
    if (count % 3 !== 0) throw new Error("Invalid sampled triangles");
    return { positions, indices, width, triangles: count / 3 };
  });
  const total = plan.reduce((sum, entry) => sum + entry.triangles, 0);
  if (!Number.isSafeInteger(total) || total < 1) {
    throw new Error("Invalid sample triangle count");
  }
  const outputViews: unknown[] = [];
  const outputAccessors: unknown[] = [];
  const outputMeshes: unknown[] = [];
  const payload = new Uint8Array(maxTriangles * 36);
  const output = new DataView(payload.buffer);
  let cursor = 0;
  let planIndex = 0;
  let remaining = maxTriangles;
  for (const mesh of meshes) {
    const outputPrimitives: unknown[] = [];
    for (let i = 0; i < collection(object(mesh).primitives).length; i++) {
      const entry = plan[planIndex++];
      if (!entry) throw new Error("Missing sample plan");
      const reserved = plan.length - planIndex;
      const quota = Math.min(
        entry.triangles,
        remaining - reserved,
        Math.max(1, Math.floor((maxTriangles * entry.triangles) / total)),
      );
      remaining -= quota;
      const selected: number[] = [];
      for (let sampleIndex = 0; sampleIndex < quota; sampleIndex++) {
        const triangle = Math.floor((sampleIndex * entry.triangles) / quota);
        for (let corner = 0; corner < 3; corner++) {
          const at = triangle * 3 + corner;
          if (!entry.indices) {
            selected.push(at);
            continue;
          }
          const { block, offset } = await entry.indices.at(at);
          selected.push(
            entry.width === 1
              ? block.getUint8(offset)
              : entry.width === 2
                ? block.getUint16(offset, true)
                : block.getUint32(offset, true),
          );
        }
      }
      // Read unique positions in source order so random indices cannot cause
      // repeated block reads. Memory is bounded by the output triangle budget.
      const values = new Map<number, [number, number, number]>();
      for (const index of [...new Set(selected)].sort((a, b) => a - b)) {
        const { block, offset } = await entry.positions.at(index);
        const point: [number, number, number] = [
          block.getFloat32(offset, true),
          block.getFloat32(offset + 4, true),
          block.getFloat32(offset + 8, true),
        ];
        if (
          point.some((axis) => !Number.isFinite(axis) || Math.abs(axis) > 1e12)
        ) {
          throw new Error("Invalid sampled position");
        }
        values.set(index, point);
      }
      entry.positions.release();
      entry.indices?.release();
      const start = cursor;
      const min = [Infinity, Infinity, Infinity];
      const max = [-Infinity, -Infinity, -Infinity];
      for (const index of selected) {
        const point = values.get(index);
        if (!point) throw new Error("Missing sampled vertex");
        for (let axis = 0; axis < 3; axis++) {
          const value = point[axis] ?? 0;
          min[axis] = Math.min(min[axis] ?? Infinity, value);
          max[axis] = Math.max(max[axis] ?? -Infinity, value);
          output.setFloat32(cursor, value, true);
          cursor += 4;
        }
      }
      const accessor = outputAccessors.length;
      outputAccessors.push({
        bufferView: outputViews.length,
        componentType: 5126,
        count: selected.length,
        type: "VEC3",
        min,
        max,
      });
      outputViews.push({
        buffer: 0,
        byteOffset: start,
        byteLength: cursor - start,
      });
      outputPrimitives.push({ attributes: { POSITION: accessor }, mode: 4 });
    }
    outputMeshes.push({ primitives: outputPrimitives });
  }
  const json = new TextEncoder().encode(
    JSON.stringify({
      asset: { version: "2.0" },
      buffers: [{ byteLength: cursor }],
      bufferViews: outputViews,
      accessors: outputAccessors,
      meshes: outputMeshes,
      nodes: nodes.map((raw) => {
        const { mesh, children, matrix, translation, rotation, scale } =
          object(raw);
        return { mesh, children, matrix, translation, rotation, scale };
      }),
      scenes: scenes.map((raw) => ({ nodes: object(raw).nodes })),
      scene: model.scene ?? 0,
    }),
  );
  const padded = Math.ceil(json.length / 4) * 4;
  if (padded > 2 * 1024 * 1024) {
    throw new RangeError("GLB sampled JSON budget");
  }
  const result = new Uint8Array(28 + padded + cursor);
  const header = new DataView(result.buffer);
  header.setUint32(0, 0x46546c67, true);
  header.setUint32(4, 2, true);
  header.setUint32(8, result.length, true);
  header.setUint32(12, padded, true);
  header.setUint32(16, 0x4e4f534a, true);
  result.fill(32, 20, 20 + padded);
  result.set(json, 20);
  header.setUint32(20 + padded, cursor, true);
  header.setUint32(24 + padded, 0x004e4942, true);
  result.set(payload.subarray(0, cursor), 28 + padded);
  signal.throwIfAborted();
  return new Blob([result], { type: "model/gltf-binary" });
}
