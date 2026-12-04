import type { AssetFormat, ModelFormat } from "../../types/asset";
import type { FontDetails } from "../../types/font";
import type { ModelDetails, TextureMetadata } from "../../types/model";
import { assetWorker } from "../workers/client";
import { inspectFontBlob, isFontFormat } from "./font";

export type AdvancedPreview =
  | {
      kind: "model";
      details: ModelDetails;
      blob?: Blob;
      format: ModelFormat;
      sourceBytes?: number;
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
): Promise<AdvancedPreview> {
  signal?.throwIfAborted();
  const cached = results.get(blob);
  if (cached?.format === format) return cached.value;

  let value: AdvancedPreview;
  if (format === "glb" || format === "gltf") {
    const { details } = await assetWorker.run(
      { operation: "model.inspect", blob, format },
      signal,
    );
    value = { kind: "model", details, blob, format };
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
