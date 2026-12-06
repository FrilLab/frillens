import type { Asset, AssetFormat } from "../../types/asset";
import { ProcessingError } from "../workers/client";
import {
  type AdvancedPreview,
  advancedCardMetadata,
  inspectAdvancedAsset,
} from "./advanced-inspection";
import { base64Bytes } from "./base64";
import { classifyAssetMimeType } from "./classify";
import { SvgStageError } from "./svg/types";

export async function processAdvancedBody(input: {
  body: string;
  mime?: string | undefined;
  format: AssetFormat;
  limit: number;
  url: string;
  signal: AbortSignal;
  onRejectedMime?: () => void;
  onAcceptedBytes?: (byteLength: number) => void;
}): Promise<{
  blob: Blob;
  fontFace?: Asset["fontFace"];
  advancedMetadata?: Asset["advancedMetadata"];
  modelPreview?: Extract<AdvancedPreview, { kind: "model" }>;
}> {
  const { body, format, limit, url, signal } = input;
  const mime = input.mime?.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  const known = classifyAssetMimeType(mime);
  const hdrCompatibleMime =
    format === "hdr" &&
    (mime === "" ||
      mime === "image/hdr" ||
      mime === "image/x-hdr" ||
      mime === "text/plain");
  if (
    known?.format !== format &&
    !hdrCompatibleMime &&
    !(!known && mime === "application/octet-stream")
  ) {
    input.onRejectedMime?.();
    throw new SvgStageError(
      "unsupported",
      "mime_classification",
      "export_restricted",
      "unsupported_mime",
    );
  }
  if (body.length > Math.ceil(limit / 3) * 4) throw new RangeError("body size");
  const bytes = base64Bytes(body);
  if (!bytes.length || bytes.length > limit) throw new RangeError("body size");
  input.onAcceptedBytes?.(bytes.length);
  const canonical =
    format === "glb"
      ? "model/gltf-binary"
      : format === "gltf"
        ? "model/gltf+json"
        : format === "ktx2"
          ? "image/ktx2"
          : format === "hdr"
            ? "image/vnd.radiance"
            : `font/${format}`;
  const blob = new Blob([bytes], { type: canonical });
  let inspected: AdvancedPreview;
  try {
    inspected = await inspectAdvancedAsset(blob, format, signal);
  } catch (error) {
    if (error instanceof ProcessingError) {
      if (error.code === "invalid") {
        throw new SvgStageError(
          "invalid",
          "security_validation",
          "invalid_svg",
          "corrupt_payload",
        );
      }
      if (error.code === "limit") {
        throw new SvgStageError(
          "oversize",
          "decoding",
          "size_limit_exceeded",
          "texture_budget_exceeded",
        );
      }
      if (error.code === "unavailable") {
        throw new SvgStageError(
          "unavailable",
          "decoding",
          "source_unavailable",
          "decoder_unavailable",
        );
      }
    }
    throw error;
  }
  if (inspected.kind !== "font") {
    const metadata = advancedCardMetadata(inspected);
    return {
      blob,
      ...(metadata ? { advancedMetadata: metadata } : {}),
      ...(inspected.kind === "model" ? { modelPreview: inspected } : {}),
    };
  }
  const { family, style, weight, sampleCoverage } = inspected.details;
  return {
    blob,
    fontFace: {
      family: family.length <= 256 ? family : "",
      style: style.slice(0, 128),
      weight,
      sampleCoverage: sampleCoverage.slice(0, 256),
      origin: new URL(url).origin,
    },
  };
}
