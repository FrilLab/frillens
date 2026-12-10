import type { Asset } from "../../types/asset";
import { assetWorker } from "../workers/client";
import { classifyAssetMimeType } from "./classify";
import { isWithinRasterBounds, parseRasterDimensions } from "./dimensions";
import { extendedFormat } from "./extended-formats";
import { cachedFontDetails, inspectFontBlob, isFontFormat } from "./font";
import { fontFilename } from "./font-name";
import { imageFormat } from "./local";
import { isMediaAsset } from "./media";
import { modelFormat } from "./model-container";
import { assetFilenameFromName } from "./resource";
import { matchesRasterSignature } from "./signatures";
import { resolveSvgExportArtifact } from "./svg/export";
import { prepareSvgPipelineFromSource } from "./svg/preview";
import { inspectSvgSprite } from "./svg/resolver";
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

export function exportName(
  asset: Asset,
  blob: Blob,
  preferFontMetadata = true,
): string {
  const format =
    imageFormat(blob.type) ??
    textureFormat(blob.type) ??
    modelFormat(blob.type) ??
    classifyAssetMimeType(blob.type)?.format;
  if (preferFontMetadata && format && isFontFormat(format)) {
    const details = cachedFontDetails(blob);
    if (details?.format === format) {
      const name = fontFilename(details, format);
      if (name) return name;
    }
  }
  return format ? assetFilenameFromName(asset.name, format) : asset.name;
}

export async function assertExportable(blob: Blob): Promise<void> {
  const classification = classifyAssetMimeType(blob.type);
  if (classification && isMediaAsset(classification))
    throw new Error("Media assets are outside the public product scope");
  const type = classification?.format ?? "unknown";
  if (isFontFormat(type)) {
    await inspectFontBlob(blob, type);
    return;
  }
  const model = modelFormat(blob.type);
  if (model) {
    if (typeof Worker === "undefined") {
      const { inspectModel } = await import("./model");
      inspectModel(new Uint8Array(await blob.arrayBuffer()), model);
    } else
      await assetWorker.run({
        operation: "model.inspect",
        blob,
        format: model,
      });
    return;
  }
  const texture = textureFormat(blob.type);
  if (texture) {
    if (typeof Worker === "undefined")
      inspectTexture(new Uint8Array(await blob.arrayBuffer()), texture);
    else
      await assetWorker.run({
        operation: "texture.inspect",
        blob,
        format: texture,
      });
    return;
  }
  const format = imageFormat(blob.type);
  if (!format) throw new Error("unsupported");
  if (format === "svg") {
    const text = await blob.text();
    const decision = evaluateSvgExportPolicy(text);
    if (!decision.allowed || decision.mode !== "original") {
      throw new SvgStageError(
        "exportRestricted",
        "export_preparation",
        "export_restricted",
        decision.reason ?? "svg_requires_sanitization",
      );
    }
    // Definition-only SVGs may legitimately have no intrinsic image size.
    // They have already passed the same XML, reference and export policy.
    if (inspectSvgSprite(text)) return;
  } else {
    const bytes = new Uint8Array(await blob.arrayBuffer());
    if (!matchesRasterSignature(bytes, format)) {
      throw new SvgStageError(
        "unsupported",
        "mime_classification",
        "invalid_svg",
        "signature_mismatch",
      );
    }
    const headerDims = parseRasterDimensions(bytes, format);
    if (
      (!headerDims && (format === "bmp" || format === "ico")) ||
      (headerDims && !isWithinRasterBounds(headerDims))
    ) {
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
  svgRepresentation?: "svg" | "png",
): Promise<PreparedExport> {
  if (isMediaAsset(asset))
    throw new Error("Media assets are outside the public product scope");
  // A supported signature is not complete validation. Use the existing consented native path.
  if (extendedFormat(asset.format))
    throw new SvgStageError(
      "unavailable",
      "export_preparation",
      "source_unavailable",
      "unsupported_preview_format",
    );
  const blob = await read(asset);
  if (blob.type === "image/svg+xml") {
    const pipeline =
      (inspectSvg ? await inspectSvg(asset) : null) ??
      prepareSvgPipelineFromSource(await blob.text());
    const artifact = await resolveSvgExportArtifact(
      pipeline,
      asset.name,
      svgRepresentation,
    );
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
