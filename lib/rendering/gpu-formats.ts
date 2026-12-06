import {
  LinearFilter,
  LinearMipmapLinearFilter,
  RGB_S3TC_DXT1_Format,
  RGBA_ASTC_4x4_Format,
  RGBA_BPTC_Format,
  RGBA_ETC2_EAC_Format,
  RGBA_S3TC_DXT5_Format,
} from "three";

export type BasisTranscodeTarget =
  | "astc"
  | "bc7"
  | "etc2"
  | "bc3"
  | "bc1"
  | "rgba32";

export interface GpuTextureCapabilities {
  readonly astc: boolean;
  readonly bc7: boolean;
  readonly etc2: boolean;
  readonly s3tc: boolean;
}

/**
 * basisu_transcoder_format enum values from the locally packaged Basis Universal
 * transcoder WASM (Three.js 0.187.0).
 */
export const BASIS_FORMAT_CODE: Record<BasisTranscodeTarget, number> = {
  etc2: 1, // cTFETC2_RGBA
  bc1: 2, // cTFBC1_RGB
  bc3: 3, // cTFBC3_RGBA
  bc7: 6, // cTFBC7_RGBA
  astc: 10, // cTFASTC_4x4_RGBA
  rgba32: 13, // cTFRGBA32
};

export const THREE_COMPRESSED_FORMAT: Partial<
  Record<BasisTranscodeTarget, number>
> = {
  astc: RGBA_ASTC_4x4_Format,
  bc7: RGBA_BPTC_Format,
  etc2: RGBA_ETC2_EAC_Format,
  bc3: RGBA_S3TC_DXT5_Format,
  bc1: RGB_S3TC_DXT1_Format,
};

export function detectGpuTextureCapabilities(
  gl: WebGLRenderingContext | WebGL2RenderingContext | null | undefined,
): GpuTextureCapabilities {
  if (!gl) {
    return { astc: false, bc7: false, etc2: false, s3tc: false };
  }
  return {
    astc: Boolean(gl.getExtension("WEBGL_compressed_texture_astc")),
    bc7: Boolean(gl.getExtension("EXT_texture_compression_bptc")),
    etc2: Boolean(gl.getExtension("WEBGL_compressed_texture_etc")),
    s3tc: Boolean(gl.getExtension("WEBGL_compressed_texture_s3tc")),
  };
}

/**
 * Selects the best supported GPU-native compressed format for a Basis KTX2
 * texture, falling back to bounded RGBA32 when no GPU compressed extension
 * is available.
 */
export function selectBasisTarget(
  capabilities: GpuTextureCapabilities | undefined,
  options?: { hasAlpha?: boolean; preferRgbaFallback?: boolean },
): BasisTranscodeTarget {
  if (!capabilities || options?.preferRgbaFallback) return "rgba32";
  if (capabilities.astc) return "astc";
  if (capabilities.bc7) return "bc7";
  if (capabilities.etc2) return "etc2";
  if (capabilities.s3tc) {
    return options?.hasAlpha === false ? "bc1" : "bc3";
  }
  return "rgba32";
}

/**
 * Computes the exact byte length of a single 2D mip level for a Basis
 * transcode target using 4x4 block alignment for GPU-compressed targets.
 */
export function expectedTranscodedByteLength(
  width: number,
  height: number,
  target: BasisTranscodeTarget,
): number {
  if (target === "rgba32") {
    return width * height * 4;
  }
  const blocksX = Math.max(1, Math.ceil(width / 4));
  const blocksY = Math.max(1, Math.ceil(height / 4));
  const bytesPerBlock = target === "bc1" ? 8 : 16;
  return blocksX * blocksY * bytesPerBlock;
}

/**
 * Selects the first mip level whose dimensions fit within `maxDimension`,
 * avoiding transcoding unnecessarily large top mip levels.
 */
export function selectMipStartLevel(
  mips: readonly { width: number; height: number }[],
  maxDimension: number,
): number {
  if (mips.length <= 1 || !Number.isFinite(maxDimension) || maxDimension <= 0) {
    return 0;
  }
  for (let i = 0; i < mips.length; i++) {
    const mip = mips[i];
    if (mip && mip.width <= maxDimension && mip.height <= maxDimension) {
      return i;
    }
  }
  return mips.length - 1;
}

export function compressedTextureMinFilter(mipCount: number) {
  return mipCount > 1 ? LinearMipmapLinearFilter : LinearFilter;
}
