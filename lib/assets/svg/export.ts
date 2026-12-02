import {
  SVG_BUDGETS,
  type SvgExportDecision,
  type SvgPipelineResult,
  SvgStageError,
} from "./types";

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
  representation: "svg" | "png" = "svg",
): Promise<SvgExportArtifact> {
  const { exportDecision } = pipeline;
  if (!exportDecision.allowed || !exportDecision.svgText) {
    throw new SvgStageError(
      "exportRestricted",
      "export_preparation",
      "export_restricted",
      exportDecision.reason ?? "export_restricted",
    );
  }
  if (representation === "png") {
    const blob = await renderSvgToPngBlob(pipeline.previewBlob);
    return {
      blob,
      filename: withExtension(baseName, "png"),
      mode: "png_fallback",
    };
  }
  const mode =
    exportDecision.mode === "sanitized"
      ? "sanitized"
      : pipeline.reconstructedSource
        ? "reconstructed"
        : "original";
  const filename = withExtension(baseName, "svg");
  return {
    blob: pipeline.previewBlob,
    filename:
      mode === "original"
        ? filename
        : `${filename.slice(0, -4).slice(0, 94 - mode.length)}.${mode}.svg`,
    mode,
  };
}
