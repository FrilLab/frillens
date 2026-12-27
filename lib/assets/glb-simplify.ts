import { readGlbMetadata } from "../wasm/glb";
import { BINARY_CHUNK_BYTES } from "./binary-source";
import { reduceStaticPreviewGeometry } from "./glb-preview-geometry";
import { allocateGlb } from "./glb-writer";
import { collection, nonNegSafeInt, object } from "./model-container";

const MAX_TRIANGLES = 300_000;
const MAX_OUTPUT_BYTES = 12 * BINARY_CHUNK_BYTES;
/** Positions of one primitive held at a time, as in the render budget. */
const MAX_VERTICES = 4_000_000;
const MAX_SOURCE_TRIANGLES = 64_000_000;
const COMPONENTS: Record<number, { bytes: number; scale: number }> = {
  5120: { bytes: 1, scale: 127 },
  5121: { bytes: 1, scale: 255 },
  5122: { bytes: 2, scale: 32767 },
  5123: { bytes: 2, scale: 65535 },
  5125: { bytes: 4, scale: 1 },
  5126: { bytes: 4, scale: 1 },
};

function component(view: DataView, at: number, type: number): number {
  switch (type) {
    case 5120:
      return view.getInt8(at);
    case 5121:
      return view.getUint8(at);
    case 5122:
      return view.getInt16(at, true);
    case 5123:
      return view.getUint16(at, true);
    case 5125:
      return view.getUint32(at, true);
    default:
      return view.getFloat32(at, true);
  }
}

interface Accessor {
  count: number;
  type: number;
  normalized: boolean;
  start: number;
  stride: number;
  width: number;
}

/** Merge vertices that share a grid cell. Returns null when over the cap. */
function cluster(
  positions: Float32Array,
  indices: Uint32Array | null,
  resolution: number,
  maxTriangles: number,
) {
  const count = positions.length / 3;
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  for (let at = 0; at < positions.length; at++) {
    const value = positions[at] ?? Number.NaN;
    if (!Number.isFinite(value) || Math.abs(value) > 1e12)
      throw new Error("Invalid vertex position");
    const axis = at % 3;
    if (value < (min[axis] ?? 0)) min[axis] = value;
    if (value > (max[axis] ?? 0)) max[axis] = value;
  }
  const [x0 = 0, y0 = 0, z0 = 0] = min;
  const extent = Math.max(
    ...max.map((value, axis) => value - (min[axis] ?? 0)),
  );
  const scale = extent > 0 ? resolution / extent : 0;
  const side = resolution + 1;
  // Occupied cells follow the surface, so a sparse table stays small.
  const capacity =
    2 ** Math.ceil(Math.log2(Math.min(count, maxTriangles) * 2 + 4));
  const keys = new Float64Array(capacity).fill(-1);
  const slots = new Uint32Array(capacity);
  const owner = new Uint32Array(count);
  const members: number[] = [];
  const sums: number[] = [];
  for (let vertex = 0; vertex < count; vertex++) {
    const x = positions[vertex * 3] ?? 0;
    const y = positions[vertex * 3 + 1] ?? 0;
    const z = positions[vertex * 3 + 2] ?? 0;
    const key =
      Math.floor((x - x0) * scale) +
      side *
        (Math.floor((y - y0) * scale) + side * Math.floor((z - z0) * scale));
    let slot = Math.imul(key ^ (key >>> 15), 0x9e3779b1) >>> 0;
    slot &= capacity - 1;
    while (keys[slot] !== -1 && keys[slot] !== key)
      slot = (slot + 1) & (capacity - 1);
    if (keys[slot] === -1) {
      if (members.length > maxTriangles) return null;
      keys[slot] = key;
      slots[slot] = members.length;
      members.push(0);
      sums.push(0, 0, 0);
    }
    const id = slots[slot] ?? 0;
    owner[vertex] = id;
    members[id] = (members[id] ?? 0) + 1;
    sums[id * 3] = (sums[id * 3] ?? 0) + x;
    sums[id * 3 + 1] = (sums[id * 3 + 1] ?? 0) + y;
    sums[id * 3 + 2] = (sums[id * 3 + 2] ?? 0) + z;
  }
  const output = new Float32Array(sums.length);
  for (let at = 0; at < sums.length; at++)
    output[at] = (sums[at] ?? 0) / (members[Math.floor(at / 3)] ?? 1);
  const triangles = new Uint32Array(maxTriangles * 3);
  let used = 0;
  const corners = indices?.length ?? count;
  for (let at = 0; at + 2 < corners; at += 3) {
    const a = owner[indices ? (indices[at] ?? 0) : at] ?? 0;
    const b = owner[indices ? (indices[at + 1] ?? 0) : at + 1] ?? 0;
    const c = owner[indices ? (indices[at + 2] ?? 0) : at + 2] ?? 0;
    if (a === b || b === c || a === c) continue;
    if (used === triangles.length) return null;
    triangles[used++] = a;
    triangles[used++] = b;
    triangles[used++] = c;
  }
  return { positions: output, indices: triangles.slice(0, used) };
}

function vertexNormals(positions: Float32Array, indices: Uint32Array) {
  const normals = new Float32Array(positions.length);
  const point = (at: number) => positions[at] ?? 0;
  for (let at = 0; at < indices.length; at += 3) {
    const [a = 0, b = 0, c = 0] = indices
      .subarray(at, at + 3)
      .map((index) => index * 3);
    const ux = point(b) - point(a);
    const uy = point(b + 1) - point(a + 1);
    const uz = point(b + 2) - point(a + 2);
    const vx = point(c) - point(a);
    const vy = point(c + 1) - point(a + 1);
    const vz = point(c + 2) - point(a + 2);
    const face = [uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx];
    for (const corner of [a, b, c])
      for (let axis = 0; axis < 3; axis++)
        normals[corner + axis] =
          (normals[corner + axis] ?? 0) + (face[axis] ?? 0);
  }
  for (let at = 0; at < normals.length; at += 3) {
    const [x = 0, y = 0, z = 0] = normals.subarray(at, at + 3);
    const length = Math.hypot(x, y, z);
    if (length > 0) normals.set([x / length, y / length, z / length], at);
    else normals.set([0, 1, 0], at);
  }
  return normals;
}

/** Continuous reduced surface for a static model whose geometry exceeds the
 * render budget. It reads the staged file in bounded slices, one primitive at
 * a time. Textures are omitted; base colors are kept.
 */
export async function simplifyStaticGlb(
  file: Blob,
  signal: AbortSignal,
  progress?: (completed: number, total: number) => void,
): Promise<Blob> {
  const { jsonBytes, binOffset, binLength } = await readGlbMetadata(
    file,
    signal,
  );
  if (binOffset === null || binLength === null)
    throw new Error("Missing GLB binary");
  const model = object(
    JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(jsonBytes)),
  );
  const materials = collection(model.materials).map((raw) => {
    const pbr = object(object(raw).pbrMetallicRoughness ?? {});
    return {
      doubleSided: true,
      pbrMetallicRoughness: {
        ...(pbr.baseColorFactor
          ? { baseColorFactor: pbr.baseColorFactor }
          : {}),
        metallicFactor: 0,
        roughnessFactor: 0.8,
      },
    };
  });
  const material = collection(model.meshes).map((mesh) =>
    collection(object(mesh).primitives).map((entry) => object(entry).material),
  );
  reduceStaticPreviewGeometry(model);
  const accessors = collection(model.accessors);
  const views = collection(model.bufferViews);
  const buffers = collection(model.buffers);
  const nodes = collection(model.nodes);
  const meshes = collection(model.meshes);
  const scenes = collection(model.scenes);
  if (buffers.length !== 1 || object(buffers[0]).uri !== undefined)
    throw new Error("Unsupported GLB buffers");
  if (nodes.length > 512 || meshes.length > 256 || scenes.length > 12)
    throw new RangeError("GLB scene budget");

  function accessor(index: unknown, type: "VEC3" | "SCALAR"): Accessor {
    const definition = object(accessors[nonNegSafeInt(index)]);
    const view = object(views[nonNegSafeInt(definition.bufferView)]);
    const layout = COMPONENTS[Number(definition.componentType)];
    const count = nonNegSafeInt(definition.count);
    const offset = nonNegSafeInt(view.byteOffset, 0);
    const length = nonNegSafeInt(view.byteLength);
    const start = nonNegSafeInt(definition.byteOffset, 0);
    if (!layout || definition.type !== type || definition.sparse !== undefined)
      throw new Error("Unsupported GLB accessor");
    const width = layout.bytes * (type === "VEC3" ? 3 : 1);
    const stride = nonNegSafeInt(view.byteStride, width);
    if (
      view.buffer !== 0 ||
      !count ||
      stride < width ||
      stride > 252 ||
      offset + length > (binLength ?? 0) ||
      start + (count - 1) * stride + width > length
    )
      throw new Error("Invalid GLB accessor");
    return {
      count,
      type: Number(definition.componentType),
      normalized: definition.normalized === true,
      start: (binOffset ?? 0) + offset + start,
      stride,
      width,
    };
  }

  async function read(
    { count, type, normalized, start, stride, width }: Accessor,
    components: number,
    output: Float32Array | Uint32Array,
  ) {
    const { bytes = 1, scale = 1 } = COMPONENTS[type] ?? {};
    const factor = normalized ? 1 / scale : 1;
    const perChunk = Math.floor(BINARY_CHUNK_BYTES / stride);
    for (let first = 0; first < count; first += perChunk) {
      const entries = Math.min(perChunk, count - first);
      const at = start + first * stride;
      const part = await file
        .slice(at, at + (entries - 1) * stride + width)
        .arrayBuffer();
      signal.throwIfAborted();
      const view = new DataView(part);
      for (let entry = 0; entry < entries; entry++)
        for (let axis = 0; axis < components; axis++)
          output[(first + entry) * components + axis] =
            component(view, entry * stride + axis * bytes, type) * factor;
    }
  }

  const plan = meshes.map((mesh) =>
    collection(object(mesh).primitives).map((raw) => {
      const primitive = object(raw);
      const position = accessor(object(primitive.attributes).POSITION, "VEC3");
      const index =
        primitive.indices === undefined
          ? null
          : accessor(primitive.indices, "SCALAR");
      const corners = index?.count ?? position.count;
      if (
        (primitive.mode !== undefined && primitive.mode !== 4) ||
        (index && ![5121, 5123, 5125].includes(index.type)) ||
        corners % 3
      )
        throw new Error("Unsupported GLB primitive");
      if (position.count > MAX_VERTICES || corners > MAX_VERTICES * 6)
        throw new RangeError("GLB vertex budget");
      return { position, index, triangles: corners / 3 };
    }),
  );
  const flat = plan.flat();
  const total = flat.reduce((sum, { triangles }) => sum + triangles, 0);
  if (!total || total > MAX_SOURCE_TRIANGLES || flat.length > 256)
    throw new RangeError("GLB primitive budget");

  const chunks: Uint8Array[] = [];
  const outputViews: unknown[] = [];
  const outputAccessors: unknown[] = [];
  let binSize = 0;
  function store(
    data: Float32Array | Uint32Array,
    extra: Record<string, unknown>,
  ) {
    outputAccessors.push({ bufferView: outputViews.length, ...extra });
    outputViews.push({
      buffer: 0,
      byteOffset: binSize,
      byteLength: data.byteLength,
    });
    chunks.push(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
    binSize += data.byteLength;
    if (binSize > MAX_OUTPUT_BYTES) throw new RangeError("GLB output budget");
    return outputAccessors.length - 1;
  }

  let finished = 0;
  const outputMeshes: unknown[] = [];
  for (const [meshIndex, primitives] of plan.entries()) {
    const outputPrimitives: unknown[] = [];
    for (const [at, { position, index, triangles }] of primitives.entries()) {
      progress?.(finished, total);
      const positions = new Float32Array(position.count * 3);
      await read(position, 3, positions);
      const indices = index ? new Uint32Array(index.count) : null;
      if (index && indices) {
        await read(index, 1, indices);
        for (const vertex of indices)
          if (vertex >= position.count) throw new Error("Invalid vertex index");
      }
      const share = Math.max(
        12,
        Math.floor((MAX_TRIANGLES * triangles) / Math.max(total, 1)),
      );
      // A closed surface crosses about 6 cells squared; coarsen if it folds.
      let resolution = Math.max(2, Math.min(1024, Math.sqrt(share / 6) | 0));
      let reduced =
        triangles <= share
          ? {
              positions,
              indices:
                indices ??
                Uint32Array.from({ length: position.count }, (_, id) => id),
            }
          : cluster(positions, indices, resolution, share);
      while (!reduced && resolution > 2) {
        signal.throwIfAborted();
        resolution = Math.max(2, Math.floor(resolution * 0.7));
        reduced = cluster(positions, indices, resolution, share);
      }
      finished += triangles;
      if (!reduced?.indices.length) continue;
      const min = [Infinity, Infinity, Infinity];
      const max = [-Infinity, -Infinity, -Infinity];
      if (!reduced.positions.every(Number.isFinite))
        throw new Error("Invalid vertex position");
      for (const [offset, value] of reduced.positions.entries()) {
        const axis = offset % 3;
        min[axis] = Math.min(min[axis] ?? value, value);
        max[axis] = Math.max(max[axis] ?? value, value);
      }
      const count = reduced.positions.length / 3;
      outputPrimitives.push({
        attributes: {
          POSITION: store(reduced.positions, {
            componentType: 5126,
            count,
            type: "VEC3",
            min,
            max,
          }),
          NORMAL: store(vertexNormals(reduced.positions, reduced.indices), {
            componentType: 5126,
            count,
            type: "VEC3",
          }),
        },
        indices: store(reduced.indices, {
          componentType: 5125,
          count: reduced.indices.length,
          type: "SCALAR",
        }),
        ...(typeof material[meshIndex]?.[at] === "number"
          ? { material: material[meshIndex][at] }
          : {}),
      });
      signal.throwIfAborted();
    }
    outputMeshes.push({ primitives: outputPrimitives });
  }
  if (!outputAccessors.length) throw new Error("Empty reduced geometry");
  // glTF meshes need a primitive, so nodes skip the ones reduced to nothing.
  const kept = outputMeshes.flatMap((mesh, index) =>
    collection(object(mesh).primitives).length ? [index] : [],
  );
  const { bytes, bin } = allocateGlb(
    {
      asset: { version: "2.0" },
      buffers: [{ byteLength: binSize }],
      bufferViews: outputViews,
      accessors: outputAccessors,
      ...(materials.length ? { materials } : {}),
      meshes: kept.map((index) => outputMeshes[index]),
      nodes: nodes.map((raw) => {
        const { mesh, children, matrix, translation, rotation, scale } =
          object(raw);
        const index = kept.indexOf(Number(mesh));
        return {
          ...(index >= 0 ? { mesh: index } : {}),
          children,
          matrix,
          translation,
          rotation,
          scale,
        };
      }),
      scenes: scenes.map((raw) => ({ nodes: object(raw).nodes })),
      scene: model.scene ?? 0,
    },
    binSize,
    MAX_OUTPUT_BYTES + 2 * BINARY_CHUNK_BYTES,
  );
  let cursor = 0;
  for (const chunk of chunks) {
    bin.set(chunk, cursor);
    cursor += chunk.byteLength;
  }
  progress?.(total, total);
  return new Blob([bytes], { type: "model/gltf-binary" });
}
