import type { Asset } from "../../types/asset";
import { isWithinRasterBounds, parseRasterDimensions } from "./dimensions";
import { imageFormat } from "./local";
import { inspectModel, modelFormat } from "./model";
import { resolveSvgExportArtifact } from "./svg/export";
import { prepareSvgPipelineFromSource } from "./svg/preview";
import { evaluateSvgExportPolicy } from "./svg/security";
import {
  SVG_BUDGETS,
  type SvgExportMode,
  type SvgPipelineResult,
  SvgStageError,
} from "./svg/types";
import { inspectTexture, textureFormat } from "./texture";

export interface PreparedExport {
  blob: Blob;
  filename: string;
  mode?: SvgExportMode;
  reason?: string;
}

export function exportName(asset: Asset, blob: Blob): string {
  const format =
    imageFormat(blob.type) ??
    textureFormat(blob.type) ??
    modelFormat(blob.type);
  if (!format || asset.format === format) return asset.name;
  if (format === "png" && /\.apng$/i.test(asset.name)) return asset.name;
  const stem = asset.name.replace(
    /\.(?:png|apng|jpe?g|webp|avif|gif|svg|ktx2|hdr|glb|gltf|unknown)$/i,
    "",
  );
  return `${stem}.${format === "jpeg" ? "jpg" : format}`;
}

export async function assertExportable(blob: Blob): Promise<void> {
  const model = modelFormat(blob.type);
  if (model) {
    inspectModel(new Uint8Array(await blob.arrayBuffer()), model);
    return;
  }
  const texture = textureFormat(blob.type);
  if (texture) {
    inspectTexture(new Uint8Array(await blob.arrayBuffer()), texture);
    return;
  }
  const format = imageFormat(blob.type);
  if (!format) throw new Error("unsupported");
  if (format === "svg") {
    const text = await blob.text();
    const decision = evaluateSvgExportPolicy(text);
    if (!decision.allowed || decision.mode !== "original") {
      // Sanitized/fallback SVGs must go through resolveSvgExportArtifact
      // so unsafe raw SVG is never exported silently.
      if (!decision.allowed) {
        throw new SvgStageError(
          "exportRestricted",
          "export_preparation",
          "export_restricted",
          decision.reason ?? "export_restricted",
        );
      }
    }
  } else {
    const bytes = new Uint8Array(await blob.arrayBuffer());
    const headerDims = parseRasterDimensions(bytes, format);
    if (headerDims && !isWithinRasterBounds(headerDims)) {
      throw new SvgStageError(
        "oversize",
        "decoding",
        "size_limit_exceeded",
        "raster_dimensions_exceeded",
      );
    }
  }
  const url = URL.createObjectURL(blob);
  try {
    const image = new Image();
    image.src = url;
    await image.decode();
    if (
      !image.naturalWidth ||
      !image.naturalHeight ||
      image.naturalWidth * image.naturalHeight > SVG_BUDGETS.maxDecodedPixels
    ) {
      throw new Error("invalid dimensions");
    }
  } finally {
    URL.revokeObjectURL(url);
  }
}

export async function prepareAssetExport(
  asset: Asset,
  read: (asset: Asset) => Promise<Blob>,
  inspectSvg?: (asset: Asset) => Promise<SvgPipelineResult | null>,
): Promise<PreparedExport> {
  const blob = await read(asset);
  if (blob.type === "image/svg+xml" || asset.format === "svg") {
    const pipeline =
      (inspectSvg ? await inspectSvg(asset) : null) ??
      prepareSvgPipelineFromSource(await blob.text());
    const artifact = await resolveSvgExportArtifact(pipeline, asset.name);
    await assertExportable(artifact.blob);
    return {
      blob: artifact.blob,
      filename: artifact.filename,
      mode: artifact.mode,
      ...(artifact.reason ? { reason: artifact.reason } : {}),
    };
  }
  await assertExportable(blob);
  return {
    blob,
    filename: exportName(asset, blob),
  };
}

export function saveBlobUrl(url: string, filename: string) {
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.append(link);
  link.click();
  link.remove();
}
