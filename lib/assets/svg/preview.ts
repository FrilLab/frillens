import { decodeSvgBytes, decodeSvgContent, parseSvgXml } from "./parse";
import { evaluateSvgExportPolicy, verifyReferenceGraph } from "./security";
import { SVG_BUDGETS, type SvgPipelineResult, SvgStageError } from "./types";

export function prepareSvgPipelineFromSource(
  source: string,
  originalBytes?: Uint8Array<ArrayBuffer>,
  reconstructed?: {
    original?: string;
    hasReconstructedAnimation?: boolean;
  },
): SvgPipelineResult {
  const { root } = parseSvgXml(source);
  const refIssue = verifyReferenceGraph(root);
  if (refIssue) {
    throw new SvgStageError(
      "svgUnsupported",
      "security_validation",
      "export_restricted",
      refIssue,
    );
  }

  const exportDecision = evaluateSvgExportPolicy(source);
  const encoder = new TextEncoder();
  const rawBytes = originalBytes ?? encoder.encode(source);

  if (exportDecision.mode === "original") {
    const previewBlob = new Blob([rawBytes], { type: "image/svg+xml" });
    return {
      originalSource: reconstructed?.original ?? source,
      ...(reconstructed?.original ? { reconstructedSource: source } : {}),
      previewSource: source,
      previewBlob,
      exportDecision,
      hasReconstructedAnimation: Boolean(
        reconstructed?.hasReconstructedAnimation,
      ),
      status: "ready",
    };
  }

  if (exportDecision.mode === "sanitized" && exportDecision.svgText) {
    const sanitizedBytes = encoder.encode(exportDecision.svgText);
    const previewBlob = new Blob([sanitizedBytes], { type: "image/svg+xml" });
    return {
      originalSource: reconstructed?.original ?? source,
      ...(reconstructed?.original ? { reconstructedSource: source } : {}),
      previewSource: exportDecision.svgText,
      previewBlob,
      exportDecision,
      hasReconstructedAnimation: Boolean(
        reconstructed?.hasReconstructedAnimation,
      ),
      status: "ready",
      diagnostic: {
        stage: "sanitization",
        ...(exportDecision.sanitization
          ? { sanitization: exportDecision.sanitization }
          : {}),
        status: "ready",
        reason: `sanitized:${(exportDecision.strippedFeatures ?? []).join(",")}`,
      },
    };
  }

  // Export is restricted (e.g. pure foreignObject, script-only, cyclic refs).
  throw new SvgStageError(
    "exportRestricted",
    "security_validation",
    "export_restricted",
    exportDecision.reason ?? "export_restricted",
  );
}

export function prepareSvgPipelineFromBytes(
  bytes: Uint8Array<ArrayBuffer>,
  maxBytes: number = SVG_BUDGETS.maxNetworkBytes,
): SvgPipelineResult {
  const source = decodeSvgBytes(bytes, maxBytes);
  return prepareSvgPipelineFromSource(source, bytes);
}

export function prepareSvgPipelineFromContent(
  content: string,
  encoding: string,
  maxBytes: number = SVG_BUDGETS.maxNetworkBytes,
): SvgPipelineResult {
  const { source, bytes } = decodeSvgContent(content, encoding, maxBytes);
  return prepareSvgPipelineFromSource(source, bytes);
}

export async function decodeImageDimensions(
  blob: Blob,
  signal?: AbortSignal,
): Promise<{ width: number; height: number }> {
  signal?.throwIfAborted();
  const image = new Image();
  const url = URL.createObjectURL(blob);
  const abort = () => image.removeAttribute("src");
  signal?.addEventListener("abort", abort, { once: true });
  try {
    image.src = url;
    await image.decode();
    signal?.throwIfAborted();
    const width = image.naturalWidth;
    const height = image.naturalHeight;
    if (!width || !height || width * height > SVG_BUDGETS.maxDecodedPixels) {
      throw new SvgStageError(
        "renderingFailed",
        "browser_decoding",
        "rendering_failed",
        "invalid_decoded_dimensions",
      );
    }
    return { width, height };
  } catch (error) {
    if (error instanceof SvgStageError) throw error;
    throw new SvgStageError(
      "renderingFailed",
      "browser_decoding",
      "rendering_failed",
      "browser_image_decode_failed",
    );
  } finally {
    signal?.removeEventListener("abort", abort);
    image.removeAttribute("src");
    URL.revokeObjectURL(url);
  }
}
