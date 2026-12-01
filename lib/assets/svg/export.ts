import {
  SVG_BUDGETS,
  type SvgExportDecision,
  type SvgPipelineResult,
  SvgStageError,
} from "./types";

export interface VisualComparisonResult {
  equivalent: boolean;
  tainted: boolean;
  originalNonTransparent: number;
  sanitizedNonTransparent: number;
  mismatchRatio: number;
  width: number;
  height: number;
}

export interface SvgExportArtifact {
  blob: Blob;
  filename: string;
  mode: SvgExportDecision["mode"];
  reason?: string;
}

export function withExtension(filename: string, ext: "svg" | "png"): string {
  const stem =
    filename
      .replace(/\.[^.]*$/, "")
      .replace(/[^a-zA-Z0-9._-]/g, "_")
      .replace(/^\.+/, "") || "image";
  return `${stem.slice(0, 90)}.${ext}`;
}

async function decodeSvgElement(blob: Blob): Promise<HTMLImageElement> {
  const url = URL.createObjectURL(blob);
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    if (
      !img.naturalWidth ||
      !img.naturalHeight ||
      img.naturalWidth * img.naturalHeight > SVG_BUDGETS.maxDecodedPixels
    ) {
      throw new SvgStageError(
        "renderingFailed",
        "browser_decoding",
        "rendering_failed",
        "invalid_decoded_dimensions",
      );
    }
    return img;
  } finally {
    URL.revokeObjectURL(url);
  }
}

function drawToComparisonCanvas(
  img: HTMLImageElement,
  width: number,
  height: number,
): { data: Uint8ClampedArray; nonTransparent: number } | { tainted: true } {
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  if (!ctx) {
    throw new SvgStageError(
      "renderingFailed",
      "export_preparation",
      "rendering_failed",
      "missing_canvas_context",
    );
  }
  ctx.clearRect(0, 0, width, height);
  ctx.drawImage(img, 0, 0, width, height);
  try {
    const data = ctx.getImageData(0, 0, width, height).data;
    let nonTransparent = 0;
    for (let i = 3; i < data.length; i += 4) {
      if ((data[i] ?? 0) > 8) nonTransparent += 1;
    }
    return { data, nonTransparent };
  } catch {
    return { tainted: true };
  }
}

export async function compareSvgVisualFidelity(
  isolatedOriginalBlob: Blob,
  sanitizedBlob: Blob,
): Promise<VisualComparisonResult> {
  const [origImg, sanImg] = await Promise.all([
    decodeSvgElement(isolatedOriginalBlob),
    decodeSvgElement(sanitizedBlob),
  ]);
  const scale = Math.min(
    1,
    256 / Math.max(1, origImg.naturalWidth),
    256 / Math.max(1, origImg.naturalHeight),
  );
  const width = Math.max(1, Math.round(origImg.naturalWidth * scale));
  const height = Math.max(1, Math.round(origImg.naturalHeight * scale));

  const origPixels = drawToComparisonCanvas(origImg, width, height);
  if ("tainted" in origPixels) {
    return {
      equivalent: false,
      tainted: true,
      originalNonTransparent: 0,
      sanitizedNonTransparent: 0,
      mismatchRatio: 1,
      width: origImg.naturalWidth,
      height: origImg.naturalHeight,
    };
  }

  const sanPixels = drawToComparisonCanvas(sanImg, width, height);
  if ("tainted" in sanPixels) {
    return {
      equivalent: false,
      tainted: true,
      originalNonTransparent: origPixels.nonTransparent,
      sanitizedNonTransparent: 0,
      mismatchRatio: 1,
      width: origImg.naturalWidth,
      height: origImg.naturalHeight,
    };
  }

  const totalPixels = width * height;
  let mismatched = 0;
  for (let i = 0; i < origPixels.data.length; i += 4) {
    const dr = Math.abs((origPixels.data[i] ?? 0) - (sanPixels.data[i] ?? 0));
    const dg = Math.abs(
      (origPixels.data[i + 1] ?? 0) - (sanPixels.data[i + 1] ?? 0),
    );
    const db = Math.abs(
      (origPixels.data[i + 2] ?? 0) - (sanPixels.data[i + 2] ?? 0),
    );
    const da = Math.abs(
      (origPixels.data[i + 3] ?? 0) - (sanPixels.data[i + 3] ?? 0),
    );
    if (Math.max(dr, dg, db, da) > 32) {
      mismatched += 1;
    }
  }

  const mismatchRatio = totalPixels > 0 ? mismatched / totalPixels : 1;
  const maxCoverage = Math.max(
    origPixels.nonTransparent,
    sanPixels.nonTransparent,
  );
  const coverageDelta =
    maxCoverage > 0
      ? Math.abs(origPixels.nonTransparent - sanPixels.nonTransparent) /
        maxCoverage
      : 0;

  const equivalent =
    origPixels.nonTransparent > 0 &&
    sanPixels.nonTransparent > 0 &&
    coverageDelta <= 0.15 &&
    mismatchRatio <= 0.08;

  return {
    equivalent,
    tainted: false,
    originalNonTransparent: origPixels.nonTransparent,
    sanitizedNonTransparent: sanPixels.nonTransparent,
    mismatchRatio,
    width: origImg.naturalWidth,
    height: origImg.naturalHeight,
  };
}

export async function renderSvgToPngBlob(svgBlob: Blob): Promise<Blob> {
  const img = await decodeSvgElement(svgBlob);
  const maxDim = 2048;
  const scale = Math.min(
    1,
    maxDim / Math.max(1, img.naturalWidth),
    maxDim / Math.max(1, img.naturalHeight),
  );
  const width = Math.max(1, Math.round(img.naturalWidth * scale));
  const height = Math.max(1, Math.round(img.naturalHeight * scale));

  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  if (!ctx) {
    throw new SvgStageError(
      "renderingFailed",
      "export_preparation",
      "rendering_failed",
      "missing_canvas_context",
    );
  }
  ctx.clearRect(0, 0, width, height);
  ctx.drawImage(img, 0, 0, width, height);

  try {
    const data = ctx.getImageData(0, 0, width, height).data;
    let nonTransparent = 0;
    for (let i = 3; i < data.length; i += 4) {
      if ((data[i] ?? 0) > 8) {
        nonTransparent += 1;
        break;
      }
    }
    if (nonTransparent === 0) {
      throw new SvgStageError(
        "exportRestricted",
        "export_preparation",
        "export_restricted",
        "blank_png_fallback",
      );
    }
  } catch (error) {
    if (error instanceof SvgStageError) throw error;
    throw new SvgStageError(
      "exportRestricted",
      "export_preparation",
      "export_restricted",
      "tainted_canvas_export_blocked",
    );
  }

  return await new Promise<Blob>((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (blob) resolve(blob);
      else {
        reject(
          new SvgStageError(
            "renderingFailed",
            "export_preparation",
            "rendering_failed",
            "png_encode_failed",
          ),
        );
      }
    }, "image/png");
  });
}

export async function resolveSvgExportArtifact(
  pipeline: SvgPipelineResult,
  baseName: string,
): Promise<SvgExportArtifact> {
  const { exportDecision } = pipeline;

  if (exportDecision.mode === "original" && exportDecision.svgText) {
    return {
      blob: new Blob([exportDecision.svgText], { type: "image/svg+xml" }),
      filename: withExtension(baseName, "svg"),
      mode: "original",
    };
  }

  if (exportDecision.mode === "sanitized" && exportDecision.svgText) {
    const sanitizedBlob = new Blob([exportDecision.svgText], {
      type: "image/svg+xml",
    });

    const reason = exportDecision.strippedFeatures?.join(",");
    if (typeof Image === "undefined" || typeof document === "undefined") {
      return {
        blob: sanitizedBlob,
        filename: withExtension(baseName, "svg"),
        mode: "sanitized",
        ...(reason ? { reason } : {}),
      };
    }

    const isolatedBlob = new Blob(
      [pipeline.reconstructedSource ?? pipeline.originalSource],
      {
        type: "image/svg+xml",
      },
    );
    const comparison = await compareSvgVisualFidelity(
      isolatedBlob,
      sanitizedBlob,
    );
    if (comparison.equivalent) {
      return {
        blob: sanitizedBlob,
        filename: withExtension(baseName, "svg"),
        mode: "sanitized",
        ...(reason ? { reason } : {}),
      };
    }

    if (!comparison.tainted && comparison.originalNonTransparent > 0) {
      const pngBlob = await renderSvgToPngBlob(isolatedBlob);
      return {
        blob: pngBlob,
        filename: withExtension(baseName, "png"),
        mode: "png_fallback",
        ...(reason ? { reason } : {}),
      };
    }

    throw new SvgStageError(
      "exportRestricted",
      "export_preparation",
      "export_restricted",
      comparison.tainted
        ? "tainted_svg_export_blocked"
        : "sanitization_changed_rendering",
    );
  }

  throw new SvgStageError(
    "exportRestricted",
    "export_preparation",
    "export_restricted",
    exportDecision.reason ?? "export_restricted",
  );
}
