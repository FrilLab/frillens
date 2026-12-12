import type { TextureMetadata } from "../../types/model";
import { basisTextureLayout } from "./basis-texture";
import { MAX_TEXTURE_BUFFER_BYTES } from "./resource";
import { inspectTexture } from "./texture";

// The existing interactive texture pixel ceiling is also the maximum total
// decoded mip pixels for an automatic CPU validation job.
const MAX_PIXELS = 2_000_000;

export async function verifyKtx2Payload(
  bytes: Uint8Array<ArrayBuffer>,
  decode: (bytes: ArrayBuffer, maxPixels: number) => Promise<void>,
): Promise<TextureMetadata> {
  if (bytes.byteLength > MAX_TEXTURE_BUFFER_BYTES)
    throw new RangeError("KTX2 source budget");
  const metadata = inspectTexture(bytes, "ktx2", true);
  if (metadata.validationStatus !== "validated_payload") return metadata;
  const partial = (warning: string): TextureMetadata => ({
    ...metadata,
    validationStatus: "header_only",
    warnings: [...(metadata.warnings ?? []), warning],
  });
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const vk = view.getUint32(12, true);
  if (vk === 0) {
    try {
      basisTextureLayout(bytes, MAX_PIXELS);
    } catch {
      return partial("basis_layout_or_budget_unverified");
    }
    try {
      await decode(bytes.buffer, MAX_PIXELS);
    } catch {
      return partial("basis_payload_unverified");
    }
    return metadata;
  }
  // Only the supported uncompressed 2D RGBA8 layout has a deterministic
  // full-payload proof here. Other encodings keep their structural metadata.
  const levels = view.getUint32(40, true);
  if (
    ![37, 43].includes(vk) ||
    view.getUint32(16, true) !== 1 ||
    view.getUint32(28, true) !== 0 ||
    view.getUint32(32, true) !== 0 ||
    view.getUint32(36, true) !== 1 ||
    view.getUint32(44, true) !== 0 ||
    levels < 1 ||
    levels >
      1 + Math.floor(Math.log2(Math.max(metadata.width, metadata.height)))
  )
    return partial("ktx2_layout_unverified");
  const spans: { start: bigint; end: bigint }[] = [];
  const add = (start: bigint, length: bigint) => {
    if (length) spans.push({ start, end: start + length });
  };
  const dfdLength = view.getUint32(52, true);
  if (!dfdLength || view.getBigUint64(72, true))
    return partial("ktx2_descriptor_unverified");
  add(BigInt(view.getUint32(48, true)), BigInt(dfdLength));
  add(BigInt(view.getUint32(56, true)), BigInt(view.getUint32(60, true)));
  let pixels = 0;
  for (let level = 0; level < levels; level++) {
    const width = Math.max(1, Math.floor(metadata.width / 2 ** level));
    const height = Math.max(1, Math.floor(metadata.height / 2 ** level));
    pixels += width * height;
    if (pixels > MAX_PIXELS) return partial("ktx2_payload_budget");
    const expected = BigInt(width * height * 4);
    const index = 80 + level * 24;
    if (
      view.getBigUint64(index + 8, true) !== expected ||
      view.getBigUint64(index + 16, true) !== expected
    )
      throw new Error("invalid KTX2 RGBA8 mip length");
    add(view.getBigUint64(index, true), expected);
  }
  spans.sort((a, b) => (a.start < b.start ? -1 : a.start > b.start ? 1 : 0));
  if (spans.some(({ start }, i) => start < (spans[i - 1]?.end ?? 0n)))
    throw new Error("overlapping KTX2 payload");
  return metadata;
}
