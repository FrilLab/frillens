import type { Asset, AssetFormat, ModelFormat } from "../../types/asset";
import type { FontDetails } from "../../types/font";
import type { ModelDetails, TextureMetadata } from "../../types/model";
import { assetWorker } from "../workers/client";
import { inspectFontBlob, isFontFormat } from "./font";
import type { DependencyResolutionRequest } from "./model";
import { resolveQuickGltfRenderBlob } from "./quick-gltf";

export type AdvancedPreview =
  | {
      kind: "model";
      details: ModelDetails;
      blob?: Blob;
      format: ModelFormat;
      sourceBytes?: number;
      reduced?: boolean;
      dependencies?: DependencyResolutionRequest[];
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
  const cached = results.get(blob);
  if (cached?.format === format) return cached.value;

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
    const { details, dependencies } = await assetWorker.run(
      { operation: "model.inspect", blob: inspectBlob, format },
      signal,
    );
    value = { kind: "model", details, blob: inspectBlob, format, dependencies };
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
  results.set(blob, { format, value });
  return value;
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
