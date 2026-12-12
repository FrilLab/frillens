import type { BasisOutput, DecoderJob } from "../../types/local-decoder";
import { basisTextureLayout } from "../assets/basis-texture";
import {
  BASIS_FORMAT_CODE,
  type BasisTranscodeTarget,
  expectedTranscodedByteLength,
} from "./gpu-formats";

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

export async function packagedWasm(path: string) {
  const url = new URL(path, self.location.href);
  if (url.protocol !== "chrome-extension:" || url.host !== self.location.host)
    throw new Error("invalid decoder URL");
  const response = await fetch(url, { credentials: "omit", redirect: "error" });
  if (!response.ok) throw new Error("packaged decoder unavailable");
  return response.arrayBuffer();
}

export async function loadBasis() {
  const { default: create, wasmUrl } = await import("frillens:basis");
  const module = (await create({
    wasmBinary: await packagedWasm(wasmUrl),
  })) as BasisModule;
  module.initializeBasis();
  return module;
}

export function decodeBasis(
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
