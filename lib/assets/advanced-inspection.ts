import type { Asset, AssetFormat, ModelFormat } from "../../types/asset";
import type { FontDetails } from "../../types/font";
import type { ModelDetails, TextureMetadata } from "../../types/model";
import { assetWorker } from "../workers/client";
import { inspectFontBlob, isFontFormat } from "./font";
import type { DependencyResolutionRequest, RenderAdmission } from "./model";
import { resolveQuickGltfRenderBlob } from "./quick-gltf";

export type AdvancedPreview =
  | {
      kind: "model";
      details: ModelDetails;
      blob?: Blob;
      format: ModelFormat;
      sourceBytes?: number;
      reduced?: boolean;
      texturesReduced?: boolean;
      /** The whole file was read, but no preview fits the render budget. */
      previewUnavailable?: boolean;
      dependencies?: DependencyResolutionRequest[];
      thumbnailAdmission?: RenderAdmission;
    }
  | { kind: "font"; details: FontDetails; blob: Blob }
  | { kind: "texture"; details: TextureMetadata; blob: Blob };

const results = new WeakMap<
  Blob,
  { format: AssetFormat; value: AdvancedPreview }
>();

export async function inspectAdvancedAsset(
  blob: Blob,
  format: AssetFormat,
  signal?: AbortSignal,
  context?: {
    url?: string | null;
    origin?: string | null;
    observedUrls?: ReadonlySet<string> | null;
    verifyDocumentScope?: () => Promise<void>;
  },
): Promise<AdvancedPreview> {
  signal?.throwIfAborted();
  const resolveDependencies = Boolean(
    format === "gltf" && context?.url && context.origin && context.observedUrls,
  );
  const cached = results.get(blob);
  if (
    cached?.format === format &&
    (!resolveDependencies ||
      (cached.value.kind === "model" && !cached.value.dependencies?.length))
  )
    return cached.value;

  let value: AdvancedPreview;
  if (format === "glb" || format === "gltf") {
    const inspectBlob =
      format === "gltf" &&
      context?.url &&
      context?.origin &&
      context?.observedUrls
        ? await resolveQuickGltfRenderBlob(
            blob,
            context.url,
            context.origin,
            context.observedUrls,
            signal,
            context.verifyDocumentScope,
          )
        : blob;
    const { details, dependencies, thumbnailAdmission } = await assetWorker.run(
      {
        operation: "model.inspect",
        blob: inspectBlob,
        format,
        thumbnail: true,
      },
      signal,
    );
    value = {
      kind: "model",
      details,
      blob: inspectBlob,
      format,
      dependencies,
      ...(thumbnailAdmission ? { thumbnailAdmission } : {}),
    };
  } else if (format === "ktx2" || format === "hdr") {
    const details = await assetWorker.run(
      { operation: "texture.inspect", blob, format },
      signal,
    );
    value = { kind: "texture", details, blob };
  } else if (isFontFormat(format)) {
    value = {
      kind: "font",
      details: await inspectFontBlob(blob, format, signal),
      blob,
    };
  } else throw new Error("unsupported advanced format");
  signal?.throwIfAborted();
  if (value.kind !== "model" || value.blob === blob)
    results.set(blob, { format, value });
  return value;
}

export function cachedModelThumbnailAdmission(blob: Blob, format: ModelFormat) {
  const cached = results.get(blob);
  return cached?.format === format &&
    cached.value.kind === "model" &&
    cached.value.blob === blob
    ? cached.value.thumbnailAdmission
    : undefined;
}

/** Do not retain the full model description on every card. */
export function advancedCardMetadata(
  preview: AdvancedPreview,
): Asset["advancedMetadata"] {
  if (preview.kind === "model")
    return {
      kind: "model",
      triangles: preview.details.geometry.triangles,
      meshes: preview.details.meshes,
      coverage: preview.details.validationCoverage,
      ...(preview.thumbnailAdmission?.allowed ? { previewAdmitted: true } : {}),
    };
  if (preview.kind === "texture")
    return {
      kind: "texture",
      width: preview.details.width,
      height: preview.details.height,
      coverage: preview.details.validationStatus,
    };
  return undefined;
}
