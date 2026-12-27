import type { ModelDetails } from "../../types/model";
import { readGlbMetadata } from "../wasm/glb";
import { BINARY_CHUNK_BYTES } from "./binary-source";
import { inspectGlbGeometryPayload } from "./glb-payload";
import { inspectModel } from "./model";
import {
  collection,
  detectImagePayload,
  EXT_BY_IMAGE_FORMAT,
  nonNegSafeInt,
  object,
  parseDataUriBytes,
  SUPPORTED_CORE_EXTENSIONS,
  safeReferenceName,
} from "./model-container";
import { MAX_TEXTURE_BUFFER_BYTES } from "./resource";

/** Equivalent structural checks to the small-model path, with bounded slices.
 * The caller owns a complete immutable file, not a remote URL or prefix.
 * No mesh decompression, GPU admission or external URI requests occur here.
 */
export async function inspectGlbFile(
  file: Blob,
  signal: AbortSignal,
  options?: Parameters<typeof inspectGlbGeometryPayload>[5],
): Promise<ModelDetails> {
  const { jsonBytes, binLength, binOffset } = await readGlbMetadata(
    file,
    signal,
  );
  const details = inspectModel(jsonBytes, "glb", undefined, binLength);
  const model = object(
    JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(jsonBytes)),
  );
  const geometryPayload = await inspectGlbGeometryPayload(
    file,
    model,
    binOffset,
    binLength,
    signal,
    options,
  );
  const buffers = collection(model.buffers);
  const images = collection(model.images);
  const views = collection(model.bufferViews);
  // The details representation caps dependency lists. Never promote a
  // truncated list to complete structural coverage.
  let complete = buffers.length <= 100 && images.length <= 100;
  const embeddedBin =
    buffers.length > 0 &&
    object(buffers[0]).uri === undefined &&
    binOffset !== null;
  for (const dependency of details.dependencies) {
    signal.throwIfAborted();
    if (dependency.role === "buffer") {
      if (
        dependency.sourceKind === "glb_bin" &&
        dependency.index === 0 &&
        embeddedBin
      ) {
        dependency.status = "validated";
      }
      if (dependency.status !== "validated") complete = false;
      continue;
    }
    const image = object(images[dependency.index]);
    let bytes: Uint8Array | null = null;
    if (dependency.sourceKind === "buffer_view") {
      const view = object(views[nonNegSafeInt(image.bufferView)]);
      const offset = nonNegSafeInt(view.byteOffset, 0);
      const length = nonNegSafeInt(view.byteLength);
      if (
        view.buffer === 0 &&
        embeddedBin &&
        binOffset !== null &&
        binLength !== null &&
        offset <= binLength &&
        length <= binLength - offset &&
        length > 0 &&
        length <= MAX_TEXTURE_BUFFER_BYTES
      ) {
        bytes = new Uint8Array(length);
        for (let at = 0; at < length; at += BINARY_CHUNK_BYTES) {
          signal.throwIfAborted();
          const count = Math.min(BINARY_CHUNK_BYTES, length - at);
          const part = new Uint8Array(
            await file
              .slice(binOffset + offset + at, binOffset + offset + at + count)
              .arrayBuffer(),
          );
          signal.throwIfAborted();
          if (part.length !== count) throw new Error("GLB truncated image");
          bytes.set(part, at);
        }
      }
    } else if (
      dependency.sourceKind === "data_uri" &&
      typeof image.uri === "string"
    ) {
      bytes =
        parseDataUriBytes(image.uri, MAX_TEXTURE_BUFFER_BYTES)?.bytes ?? null;
    }
    const detected = bytes ? detectImagePayload(bytes) : null;
    if (
      !bytes ||
      !detected ||
      (typeof image.mimeType === "string" &&
        image.mimeType !== detected.mimeType)
    ) {
      complete = false;
      continue;
    }
    dependency.status = "validated";
    dependency.byteLength = bytes.length;
    dependency.mimeType = detected.mimeType;
    const stem =
      typeof image.name === "string" && image.name.trim()
        ? safeReferenceName(image.name.trim())
        : `embedded-texture-${dependency.index + 1}`;
    const ext = EXT_BY_IMAGE_FORMAT[detected.format] ?? "bin";
    const name = stem.toLowerCase().endsWith(`.${ext}`)
      ? stem
      : `${stem}.${ext}`;
    details.embeddedTextures.push({
      index: dependency.index,
      name,
      mimeType: detected.mimeType,
      byteLength: bytes.length,
      ...(detected.width !== undefined ? { width: detected.width } : {}),
      ...(detected.height !== undefined ? { height: detected.height } : {}),
    });
    const reference = details.references.find(
      (item) => item.index === dependency.index,
    );
    if (reference) reference.name = name;
  }
  signal.throwIfAborted();
  const unsupported = details.extensionsRequired.some(
    (extension) => !SUPPORTED_CORE_EXTENSIONS.has(extension),
  );
  return {
    ...details,
    geometryPayload,
    validationCoverage: unsupported
      ? "unsupported_extension"
      : complete
        ? "structural"
        : "incomplete_dependencies",
    // Temporary staging is not a retained original/package export source.
    packageReady: false,
    checksPerformed: [
      ...details.checksPerformed,
      "Complete GLB response byte count and chunk layout",
      ...(geometryPayload === "checked"
        ? ["Embedded primitive positions and index values (bounded WASM scan)"]
        : []),
      ...(details.embeddedTextures.length > 0
        ? ["Embedded image signatures and dimensions (bounded per image)"]
        : []),
    ],
  };
}
