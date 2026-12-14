import type { Asset, AssetFormat } from "../../types/asset";
import { ProcessingError } from "../workers/client";
import {
  type AdvancedPreview,
  advancedCardMetadata,
  inspectAdvancedAsset,
} from "./advanced-inspection";
import { base64Bytes } from "./base64";
import { classifyAssetMimeType } from "./classify";
import { isFontFormat } from "./font";
import { SvgStageError } from "./svg/types";

export async function processAdvancedBody(input: {
  body: string;
  mime?: string | undefined;
  format: AssetFormat;
  fontCandidate?: boolean;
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
  const { body, limit, url, signal } = input;
  let format = input.format;
  const mime = input.mime?.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  const known = classifyAssetMimeType(mime);
  if (body.length > Math.ceil(limit / 3) * 4) throw new RangeError("body size");
  const bytes = base64Bytes(body);
  if (!bytes.length || bytes.length > limit) throw new RangeError("body size");
  if (input.fontCandidate && format === "unknown") {
    const magic = String.fromCharCode(...bytes.subarray(0, 4));
    const detected =
      magic === "wOF2"
        ? "woff2"
        : magic === "wOFF"
          ? "woff"
          : magic === "OTTO"
            ? "otf"
            : magic === "\x00\x01\x00\x00" || magic === "true"
              ? "ttf"
              : null;
    if (
      !detected ||
      (known && (!isFontFormat(known.format) || known.format !== detected)) ||
      (!known && mime !== "application/octet-stream" && mime !== "")
    ) {
      input.onRejectedMime?.();
      throw new SvgStageError(
        "unsupported",
        "security_validation",
        "export_restricted",
        "signature_mismatch",
      );
    }
    format = detected;
  }
  const hdrCompatibleMime =
    format === "hdr" &&
    (mime === "" ||
      mime === "image/hdr" ||
      mime === "image/x-hdr" ||
      mime === "text/plain");
  // Some static CDNs serve glTF JSON with a generic MIME. The observed
  // format selects the parser, which must still accept the actual document.
  const gltfCompatibleMime =
    format === "gltf" && (mime === "text/plain" || mime === "application/json");
  if (
    known?.format !== format &&
    !hdrCompatibleMime &&
    !gltfCompatibleMime &&
    !(
      !known &&
      (mime === "application/octet-stream" ||
        (input.fontCandidate && mime === ""))
    )
  ) {
    input.onRejectedMime?.();
    throw new SvgStageError(
      "unsupported",
      "mime_classification",
      "export_restricted",
      "unsupported_mime",
    );
  }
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
