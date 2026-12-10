import type { AssetFormat, FontFormat } from "../../types/asset";
import type { FontDetails } from "../../types/font";
import { assetWorker, ProcessingError } from "../workers/client";
import { MAX_MODEL_BYTES } from "./resource";
import { SvgStageError } from "./svg/types";

export function isFontFormat(format: AssetFormat): format is FontFormat {
  return (
    format === "ttf" ||
    format === "otf" ||
    format === "woff" ||
    format === "woff2"
  );
}

const details = new WeakMap<Blob, FontDetails>();

/** Only return metadata tied to the exact successfully inspected Blob. */
export function cachedFontDetails(blob: Blob): FontDetails | undefined {
  return details.get(blob);
}

export async function inspectFontBlob(
  blob: Blob,
  format: FontFormat,
  signal?: AbortSignal,
) {
  if (blob.size <= 0)
    throw new SvgStageError(
      "unavailable",
      "decoding",
      "source_unavailable",
      "missing_response_body",
    );
  if (blob.size > MAX_MODEL_BYTES)
    throw new SvgStageError(
      "oversize",
      "decoding",
      "size_limit_exceeded",
      "font_bytes_exceeded",
    );
  signal?.throwIfAborted();
  const cached = details.get(blob);
  if (cached?.format === format) return cached;
  try {
    const parsed = await assetWorker.run(
      { operation: "font.inspect", blob, format },
      signal,
    );
    signal?.throwIfAborted();
    details.set(blob, parsed);
    return parsed;
  } catch (error) {
    if (error instanceof ProcessingError && error.code === "invalid")
      throw new SvgStageError(
        "unsupported",
        "security_validation",
        "export_restricted",
        "invalid_font_structure",
      );
    throw error;
  }
}
