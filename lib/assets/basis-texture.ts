import { inspectTexture } from "./texture";

export function basisTextureLayout(bytes: Uint8Array, maxPixels: number) {
  if (
    !Number.isSafeInteger(maxPixels) ||
    maxPixels < 1 ||
    maxPixels > 16_000_000
  )
    throw new Error("invalid Basis output budget");
  const texture = inspectTexture(bytes, "ktx2", true);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const u32 = (offset: number) => view.getUint32(offset, true);
  const u64 = (offset: number) => Number(view.getBigUint64(offset, true));
  const { width, height } = texture;
  const levels = u32(40);
  const scheme = u32(44);
  if (
    texture.validationStatus !== "validated_payload" ||
    u32(12) !== 0 ||
    u32(16) !== 1 ||
    u32(28) !== 0 ||
    u32(32) !== 0 ||
    u32(36) !== 1 ||
    levels < 1 ||
    width > 4096 ||
    height > 4096 ||
    levels > 1 + Math.floor(Math.log2(Math.max(width, height)))
  )
    throw new Error("unsupported Basis texture layout");

  const dfd = u32(48);
  const dfdLength = u32(52);
  if (
    ![44, 60].includes(dfdLength) ||
    u32(dfd + 4) !== 0 ||
    view.getUint16(dfd + 8, true) !== 2 ||
    view.getUint16(dfd + 10, true) !== dfdLength - 4 ||
    u32(dfd + 16) !== 0x0303 ||
    bytes[dfd + 15] !== 0
  )
    throw new Error("unsupported Basis data format");
  const etc1s = bytes[dfd + 12] === 163 && scheme === 1;
  const uastc = bytes[dfd + 12] === 166 && (scheme === 0 || scheme === 2);
  const transfer = bytes[dfd + 14];
  if ((!etc1s && !uastc) || (transfer !== 1 && transfer !== 2))
    throw new Error("unsupported Basis encoding");

  const spans: { start: number; end: number }[] = [];
  function span(start: number, length: number) {
    if (!length) return;
    if (start < 80 + levels * 24 || start + length > bytes.length)
      throw new Error("invalid Basis byte range");
    spans.push({ start, end: start + length });
  }
  span(dfd, dfdLength);
  span(u32(56), u32(60));
  const sgd = u64(64);
  const sgdLength = u64(72);
  span(sgd, sgdLength);
  if (etc1s) {
    if (
      sgdLength < 20 + levels * 20 ||
      sgdLength !==
        20 +
          levels * 20 +
          u32(sgd + 4) +
          u32(sgd + 8) +
          u32(sgd + 12) +
          u32(sgd + 16) ||
      u32(sgd + 16) !== 0
    )
      throw new Error("invalid Basis global data");
  } else if (sgdLength) throw new Error("unexpected Basis global data");

  let pixels = 0;
  const mips: { width: number; height: number }[] = [];
  for (let level = 0; level < levels; level++) {
    const index = 80 + level * 24;
    const start = u64(index);
    const length = u64(index + 8);
    const raw = u64(index + 16);
    span(start, length);
    const w = Math.max(1, width >> level);
    const h = Math.max(1, height >> level);
    pixels += w * h;
    if (!length || pixels > maxPixels) throw new Error("Basis texture budget");
    if (etc1s) {
      const descriptor = sgd + 20 + level * 20;
      const rgbStart = u32(descriptor + 4);
      const rgbLength = u32(descriptor + 8);
      const alphaStart = u32(descriptor + 12);
      const alphaLength = u32(descriptor + 16);
      if (
        raw ||
        u32(descriptor) ||
        !rgbLength ||
        rgbStart + rgbLength > length ||
        alphaStart + alphaLength > length ||
        (alphaLength &&
          alphaStart < rgbStart + rgbLength &&
          rgbStart < alphaStart + alphaLength)
      )
        throw new Error("invalid Basis slice");
    } else {
      const blocks = Math.ceil(w / 4) * Math.ceil(h / 4) * 16;
      if (raw !== blocks || (scheme === 0 && length !== blocks))
        throw new Error("invalid UASTC level size");
    }
    mips.push({ width: w, height: h });
  }
  spans.sort((a, b) => a.start - b.start);
  if (spans.some(({ start }, i) => start < (spans[i - 1]?.end ?? 0)))
    throw new Error("overlapping Basis data");
  return { width, height, mips, pixels, srgb: transfer === 2, etc1s };
}
