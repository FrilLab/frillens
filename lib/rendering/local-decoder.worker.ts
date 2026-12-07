import type {
  BasisOutput,
  DecoderJob,
  DracoOutput,
  DracoPrimitive,
} from "../../types/local-decoder";
import { basisTextureLayout } from "../assets/basis-texture";
import { MAX_MODEL_BYTES, MAX_TEXTURE_BUFFER_BYTES } from "../assets/resource";
import {
  BASIS_FORMAT_CODE,
  type BasisTranscodeTarget,
  expectedTranscodedByteLength,
} from "./gpu-formats";

interface DracoMesh {
  ptr: number;
  num_points(): number;
  num_faces(): number;
}

interface DracoAttributeHandle {
  ptr: number;
  num_components(): number;
}

interface DracoDecoder {
  GetEncodedGeometryType(bytes: Int8Array): number;
  DecodeArrayToMesh(
    bytes: Int8Array,
    length: number,
    mesh: DracoMesh,
  ): { ok(): boolean };
  GetAttributeByUniqueId(mesh: DracoMesh, id: number): DracoAttributeHandle;
  GetAttributeDataArrayForAllPoints(
    mesh: DracoMesh,
    attribute: DracoAttributeHandle,
    type: number,
    byteLength: number,
    pointer: number,
  ): boolean;
  GetTrianglesUInt32Array(
    mesh: DracoMesh,
    byteLength: number,
    pointer: number,
  ): boolean;
}

interface DracoModule {
  Decoder: new () => DracoDecoder;
  Mesh: new () => DracoMesh;
  destroy(value: DracoMesh | DracoDecoder): void;
  _malloc(size: number): number;
  _free(pointer: number): void;
  HEAPF32: Float32Array<ArrayBuffer>;
  TRIANGULAR_MESH: number;
  DT_INT8: number;
  DT_UINT8: number;
  DT_INT16: number;
  DT_UINT16: number;
  DT_UINT32: number;
  DT_FLOAT32: number;
}

interface KTX2File {
  isValid(): boolean;
  isETC1S(): boolean;
  isUASTC(): boolean;
  getWidth(): number;
  getHeight(): number;
  getLevels(): number;
  getLayers(): number;
  getFaces(): number;
  startTranscoding(): boolean;
  getImageLevelInfo(
    level: number,
    layer: number,
    face: number,
  ): { origWidth: number; origHeight: number };
  getImageTranscodedSizeInBytes(
    level: number,
    layer: number,
    face: number,
    format: number,
  ): number;
  transcodeImage(
    output: Uint8Array,
    level: number,
    layer: number,
    face: number,
    format: number,
    flags: number,
    channel0: number,
    channel1: number,
  ): boolean;
  close(): void;
  delete(): void;
}

interface BasisModule {
  initializeBasis(): void;
  KTX2File: new (bytes: Uint8Array) => KTX2File;
}

async function packagedWasm(path: string) {
  const url = new URL(path, self.location.href);
  if (url.protocol !== "chrome-extension:" || url.host !== self.location.host)
    throw new Error("invalid decoder URL");
  const response = await fetch(url, { credentials: "omit", redirect: "error" });
  if (!response.ok) throw new Error("packaged decoder unavailable");
  return response.arrayBuffer();
}

let draco: Promise<{ module: DracoModule }> | undefined;
let basis: Promise<BasisModule> | undefined;

async function loadDraco() {
  const { default: create, wasmUrl } = await import("frillens:draco");
  const wasmBinary = await packagedWasm(wasmUrl);
  return new Promise<{ module: DracoModule }>((resolve) => {
    create({
      wasmBinary,
      onModuleLoaded: (module) => resolve({ module: module as DracoModule }),
    });
  });
}

async function loadBasis() {
  const { default: create, wasmUrl } = await import("frillens:basis");
  const module = (await create({
    wasmBinary: await packagedWasm(wasmUrl),
  })) as BasisModule;
  module.initializeBasis();
  return module;
}

function decodeMesh(
  module: DracoModule,
  bytes: ArrayBuffer,
  primitive: DracoPrimitive,
): DracoOutput {
  const { points, indices, attributes } = primitive;
  if (
    !Number.isSafeInteger(points) ||
    points < 1 ||
    points > 1_000_000 ||
    !Number.isSafeInteger(indices) ||
    indices < 3 ||
    indices > 1_000_000 ||
    indices % 3 ||
    !attributes.length ||
    attributes.length > 16
  )
    throw new Error("invalid Draco size");
  const input = new Int8Array(bytes);
  const decoder = new module.Decoder();
  const mesh = new module.Mesh();
  try {
    if (
      decoder.GetEncodedGeometryType(input) !== module.TRIANGULAR_MESH ||
      !decoder.DecodeArrayToMesh(input, input.length, mesh).ok() ||
      !mesh.ptr ||
      mesh.num_points() !== points ||
      mesh.num_faces() * 3 !== indices
    )
      throw new Error("Draco output exceeds declared geometry");

    const formats = {
      5120: { ArrayType: Int8Array, type: module.DT_INT8 },
      5121: { ArrayType: Uint8Array, type: module.DT_UINT8 },
      5122: { ArrayType: Int16Array, type: module.DT_INT16 },
      5123: { ArrayType: Uint16Array, type: module.DT_UINT16 },
      5125: { ArrayType: Uint32Array, type: module.DT_UINT32 },
      5126: { ArrayType: Float32Array, type: module.DT_FLOAT32 },
    } as const;
    function copyArray<T>(size: number, copy: (pointer: number) => T) {
      const pointer = module._malloc(size);
      if (!pointer) throw new Error("Draco decoder heap cap reached");
      try {
        return copy(pointer);
      } finally {
        module._free(pointer);
      }
    }
    let outputSize = indices * 4;
    const decoded = attributes.map(
      ({ name, id, components, componentType }) => {
        const format = formats[componentType as keyof typeof formats];
        if (
          !Number.isSafeInteger(id) ||
          id < 0 ||
          id > 65535 ||
          !Number.isSafeInteger(components) ||
          components < 1 ||
          components > 4 ||
          !format
        )
          throw new Error("invalid Draco attribute");
        const attr = decoder.GetAttributeByUniqueId(mesh, id);
        if (!attr?.ptr || attr.num_components() !== components)
          throw new Error("Draco accessor mismatch");
        const count = points * components;
        const size = count * format.ArrayType.BYTES_PER_ELEMENT;
        outputSize += size;
        if (outputSize > 48 * 1024 * 1024)
          throw new Error("Draco output budget");
        const values = copyArray(size, (pointer) => {
          if (
            !decoder.GetAttributeDataArrayForAllPoints(
              mesh,
              attr,
              format.type,
              size,
              pointer,
            )
          )
            throw new Error("invalid Draco attribute output");
          return new format.ArrayType(
            module.HEAPF32.buffer,
            pointer,
            count,
          ).slice();
        });
        if (
          values instanceof Float32Array &&
          values.some(
            (value) => !Number.isFinite(value) || Math.abs(value) > 1e12,
          )
        )
          throw new Error("invalid Draco vertex data");
        return { name, components, values };
      },
    );
    const index = copyArray(indices * 4, (pointer) => {
      if (!decoder.GetTrianglesUInt32Array(mesh, indices * 4, pointer))
        throw new Error("invalid Draco index output");
      return new Uint32Array(module.HEAPF32.buffer, pointer, indices).slice();
    });
    if (index.some((value) => value >= points))
      throw new Error("Draco index out of range");
    return { index, attributes: decoded };
  } finally {
    module.destroy(mesh);
    module.destroy(decoder);
  }
}

function decodeBasis(
  module: BasisModule,
  job: Extract<DecoderJob, { kind: "basis" }>,
): BasisOutput {
  const bytes = new Uint8Array(job.bytes);
  const layout = basisTextureLayout(bytes, Math.min(job.maxPixels, 16_000_000));
  const file = new module.KTX2File(bytes);
  try {
    if (
      !file.isValid() ||
      (layout.etc1s ? !file.isETC1S() : !file.isUASTC()) ||
      file.getWidth() !== layout.width ||
      file.getHeight() !== layout.height ||
      file.getLevels() !== layout.mips.length ||
      (file.getLayers() || 1) !== 1 ||
      file.getFaces() !== 1 ||
      !file.startTranscoding()
    )
      throw new Error("invalid Basis payload");
    const target: BasisTranscodeTarget = job.target ?? "rgba32";
    const formatCode = BASIS_FORMAT_CODE[target] ?? BASIS_FORMAT_CODE.rgba32;
    const startLevel =
      job.minLevel !== undefined
        ? Math.min(Math.max(0, job.minLevel), layout.mips.length - 1)
        : 0;
    const mips = layout.mips.flatMap(({ width, height }, level) => {
      if (job.level !== undefined && job.level !== level) return [];
      if (job.level === undefined && level < startLevel) return [];
      const info = file.getImageLevelInfo(level, 0, 0);
      const size = file.getImageTranscodedSizeInBytes(level, 0, 0, formatCode);
      const expected = expectedTranscodedByteLength(width, height, target);
      if (
        info.origWidth !== width ||
        info.origHeight !== height ||
        size !== expected ||
        size <= 0
      )
        throw new Error("Basis decoded allocation mismatch");
      const pixels = new Uint8Array(size);
      if (!file.transcodeImage(pixels, level, 0, 0, formatCode, 0, -1, -1))
        throw new Error("Basis transcode failed");
      return [{ width, height, pixels }];
    });
    if (!mips.length) throw new Error("invalid Basis mip selection");
    return { srgb: layout.srgb, target, mips };
  } finally {
    file.close();
    file.delete();
  }
}

const decoderScope = self as unknown as {
  addEventListener(
    type: "message",
    handler: (event: MessageEvent<{ id: number; job: DecoderJob }>) => void,
  ): void;
  postMessage(message: unknown, transfer?: Transferable[]): void;
};

decoderScope.addEventListener(
  "message",
  (event: MessageEvent<{ id: number; job: DecoderJob }>) => {
    void (async () => {
      const { id, job } = event.data;
      try {
        const maxBytes =
          job.kind === "basis" ? MAX_TEXTURE_BUFFER_BYTES : MAX_MODEL_BYTES;
        if (!job.bytes.byteLength || job.bytes.byteLength > maxBytes)
          throw new Error("decoder source limit");
        if (job.kind === "draco") {
          draco ??= loadDraco();
          const { module } = await draco;
          const result = decodeMesh(module, job.bytes, job.primitive);
          decoderScope.postMessage({ id, result }, [
            result.index.buffer,
            ...result.attributes.map(({ values }) => values.buffer),
          ]);
        } else {
          basis ??= loadBasis();
          const module = await basis;
          const result = decodeBasis(module, job);
          decoderScope.postMessage(
            { id, result },
            result.mips.map(({ pixels }) => pixels.buffer),
          );
        }
      } catch {
        decoderScope.postMessage({ id });
      }
    })();
  },
);
