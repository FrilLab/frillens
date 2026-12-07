import type { MediaFormat } from "../../types/asset";
import { assetWorker, ProcessingError } from "../workers/client";
import { assertMediaStructure, MEDIA_MIME } from "./media";
import { MAX_MEDIA_BYTES } from "./resource";
import { SvgStageError } from "./svg/types";

export async function validateMediaBlob(
  blob: Blob,
  format: MediaFormat,
  signal?: AbortSignal,
) {
  const streamable =
    format === "mp4" ||
    format === "mov" ||
    format === "m4a" ||
    format === "wav" ||
    format === "mp3";
  if (!streamable && blob.size > MAX_MEDIA_BYTES)
    throw new SvgStageError(
      "oversize",
      "decoding",
      "size_limit_exceeded",
      "media_bytes_exceeded",
    );
  signal?.throwIfAborted();
  if (typeof Worker === "undefined") {
    if (blob.size > MAX_MEDIA_BYTES)
      throw new SvgStageError(
        "oversize",
        "decoding",
        "size_limit_exceeded",
        "media_bytes_exceeded",
      );
    assertMediaStructure(new Uint8Array(await blob.arrayBuffer()), format);
    signal?.throwIfAborted();
    return;
  }
  try {
    await assetWorker.run(
      { operation: "media.validate", blob, format },
      signal,
    );
  } catch (error) {
    if (error instanceof ProcessingError && error.code === "invalid")
      throw new SvgStageError(
        "unsupported",
        "security_validation",
        "export_restricted",
        "unsupported_or_incomplete_media_container",
      );
    if (error instanceof ProcessingError && error.code === "limit")
      throw new SvgStageError(
        "oversize",
        "decoding",
        "size_limit_exceeded",
        "media_structure_budget_exceeded",
      );
    throw new SvgStageError(
      "unavailable",
      "response_availability",
      "source_unavailable",
      "media_validation_unavailable",
    );
  }
}

export async function validatedMediaBlob(
  bytes: Uint8Array<ArrayBuffer>,
  format: MediaFormat,
  signal?: AbortSignal,
) {
  const blob = new Blob([bytes], { type: MEDIA_MIME[format] });
  await validateMediaBlob(blob, format, signal);
  return blob;
}
