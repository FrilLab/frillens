import type { PreviewUnavailableReason } from "../../types/asset";
import {
  type BasisTranscodeTarget,
  expectedTranscodedByteLength,
  type GpuTextureCapabilities,
  selectBasisTarget,
} from "./gpu-formats";

export type RenderQualityTier =
  | "full"
  | "reduced_textures"
  | "thumbnail_mip"
  | "rejected";

export interface ModelWorkloadTexture {
  width: number;
  height: number;
  levels: number;
  isBasis: boolean;
  hasAlpha?: boolean;
}

export interface ModelWorkloadInput {
  mode: "interactive" | "thumbnail";
  geometryBytes: number;
  meshCount: number;
  drawCalls: number;
  triangleCount: number;
  materialCount: number;
  textures: readonly ModelWorkloadTexture[];
  decoderWorkspaceBytes: number;
  renderTargetBytes: number;
  availableGpuBudgetBytes: number;
  gpuCapabilities?: GpuTextureCapabilities;
  unsupportedRequiredExtension?: boolean;
  missingDependencies?: number;
}

export interface ModelRenderPlan {
  readonly allowed: boolean;
  readonly tier: RenderQualityTier;
  readonly reducedQuality: boolean;
  readonly maxTextureDimension: number;
  readonly basisTarget: BasisTranscodeTarget;
  readonly estimatedGeometryBytes: number;
  readonly estimatedTextureBytes: number;
  readonly estimatedDecoderBytes: number;
  readonly estimatedRenderTargetBytes: number;
  readonly estimatedGpuTotalBytes: number;
  readonly rejectionReason?: PreviewUnavailableReason;
}

const HARD_LIMITS = {
  maxMeshes: 512,
  maxDrawCallsInteractive: 1024,
  maxDrawCallsThumbnail: 256,
  maxGeometryBytesInteractive: 64 * 1024 * 1024,
  maxGeometryBytesThumbnail: 16 * 1024 * 1024,
  maxDecoderWorkspaceBytes: 96 * 1024 * 1024,
} as const;

function estimateTextureChainBytes(
  texture: ModelWorkloadTexture,
  maxDimension: number,
  basisTarget: BasisTranscodeTarget,
): number {
  let w = texture.width;
  let h = texture.height;
  // Walk down mip chain until fitting maxDimension
  let level = 0;
  const totalLevels = Math.max(1, texture.levels);
  while (
    (w > maxDimension || h > maxDimension) &&
    level + 1 < totalLevels &&
    (w > 1 || h > 1)
  ) {
    w = Math.max(1, Math.floor(w / 2));
    h = Math.max(1, Math.floor(h / 2));
    level++;
  }
  // If raster texture has no prebuilt mips, adaptive downsampling caps dimensions
  if (!texture.isBasis && (w > maxDimension || h > maxDimension)) {
    const scale = Math.min(maxDimension / w, maxDimension / h);
    w = Math.max(1, Math.round(w * scale));
    h = Math.max(1, Math.round(h * scale));
  }
  const target: BasisTranscodeTarget = texture.isBasis ? basisTarget : "rgba32";
  const baseBytes = expectedTranscodedByteLength(w, h, target);
  // Mipmap pyramid adds ~1/3 overhead
  return totalLevels > 1 ? Math.ceil((baseBytes * 4) / 3) : baseBytes;
}

/**
 * Replaces binary source-size rejection with workload-based adaptive render
 * planning. Tries progressive texture quality tiers before rejecting.
 */
export function planModelRender(input: ModelWorkloadInput): ModelRenderPlan {
  const basisTarget = selectBasisTarget(input.gpuCapabilities);
  const baseRejected = (
    reason: PreviewUnavailableReason,
    estimatedTextureBytes = 0,
  ): ModelRenderPlan => ({
    allowed: false,
    tier: "rejected",
    reducedQuality: false,
    maxTextureDimension: 0,
    basisTarget,
    estimatedGeometryBytes: input.geometryBytes,
    estimatedTextureBytes,
    estimatedDecoderBytes: input.decoderWorkspaceBytes,
    estimatedRenderTargetBytes: input.renderTargetBytes,
    estimatedGpuTotalBytes:
      input.geometryBytes + estimatedTextureBytes + input.renderTargetBytes,
    rejectionReason: reason,
  });

  if (input.unsupportedRequiredExtension) {
    return baseRejected("unsupported_extension");
  }
  if ((input.missingDependencies ?? 0) > 0) {
    return baseRejected("missing_dependency");
  }

  const maxDrawCalls =
    input.mode === "thumbnail"
      ? HARD_LIMITS.maxDrawCallsThumbnail
      : HARD_LIMITS.maxDrawCallsInteractive;
  const maxGeomBytes =
    input.mode === "thumbnail"
      ? HARD_LIMITS.maxGeometryBytesThumbnail
      : HARD_LIMITS.maxGeometryBytesInteractive;

  if (
    input.meshCount > HARD_LIMITS.maxMeshes ||
    input.drawCalls > maxDrawCalls ||
    input.geometryBytes > maxGeomBytes ||
    input.decoderWorkspaceBytes > HARD_LIMITS.maxDecoderWorkspaceBytes
  ) {
    return baseRejected("budget_exceeded");
  }

  const candidateTiers: {
    tier: Exclude<RenderQualityTier, "rejected">;
    maxDim: number;
    reduced: boolean;
  }[] =
    input.mode === "thumbnail"
      ? [
          { tier: "thumbnail_mip", maxDim: 512, reduced: false },
          { tier: "thumbnail_mip", maxDim: 256, reduced: true },
          { tier: "thumbnail_mip", maxDim: 128, reduced: true },
        ]
      : [
          { tier: "full", maxDim: 4096, reduced: false },
          { tier: "reduced_textures", maxDim: 2048, reduced: true },
          { tier: "reduced_textures", maxDim: 1024, reduced: true },
          { tier: "reduced_textures", maxDim: 512, reduced: true },
          { tier: "reduced_textures", maxDim: 256, reduced: true },
        ];

  let lastTextureBytes = 0;
  for (const candidate of candidateTiers) {
    let textureBytes = 0;
    for (const tex of input.textures) {
      textureBytes += estimateTextureChainBytes(
        tex,
        candidate.maxDim,
        basisTarget,
      );
    }
    lastTextureBytes = textureBytes;
    const totalGpu =
      input.geometryBytes + textureBytes + input.renderTargetBytes;
    if (totalGpu <= input.availableGpuBudgetBytes) {
      const anyClamped = input.textures.some(
        (t) => t.width > candidate.maxDim || t.height > candidate.maxDim,
      );
      return {
        allowed: true,
        tier: candidate.tier,
        reducedQuality: candidate.reduced && anyClamped,
        maxTextureDimension: candidate.maxDim,
        basisTarget,
        estimatedGeometryBytes: input.geometryBytes,
        estimatedTextureBytes: textureBytes,
        estimatedDecoderBytes: input.decoderWorkspaceBytes,
        estimatedRenderTargetBytes: input.renderTargetBytes,
        estimatedGpuTotalBytes: totalGpu,
      };
    }
  }

  return baseRejected("budget_exceeded", lastTextureBytes);
}
