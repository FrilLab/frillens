import { withExtension } from "./export";
import { prepareSvgPipelineFromSource } from "./preview";
import { inspectSvgSprite } from "./resolver";
import { SvgStageError } from "./types";

/** Require unchanged safe output so draft text, preview and export agree. */
export function prepareEditedSvg(source: string) {
  const pipeline = prepareSvgPipelineFromSource(source);
  if (pipeline.exportDecision.mode !== "original") {
    throw new SvgStageError(
      "exportRestricted",
      "security_validation",
      "export_restricted",
      "edited_svg_requires_sanitization",
    );
  }
  const sprite = inspectSvgSprite(source);
  let previewBlob = pipeline.previewBlob;
  if (sprite) {
    const grid =
      sprite.preview() ?? sprite.preview(128) ?? sprite.preview(12, 6);
    if (!grid) {
      throw new SvgStageError(
        "renderingFailed",
        "browser_decoding",
        "rendering_failed",
        "sprite_preview_unavailable",
      );
    }
    previewBlob = new Blob([grid.source], { type: "image/svg+xml" });
  }
  return { source, blob: pipeline.previewBlob, previewBlob, sprite };
}

export function editedSvgFilename(name: string) {
  return `${withExtension(name, "svg").slice(0, -4)}-edited.svg`;
}
