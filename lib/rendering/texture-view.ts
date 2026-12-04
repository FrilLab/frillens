import { parseRasterDimensions } from "../assets/dimensions";
import { imageFormat } from "../assets/local";
import { MAX_ASSET_BYTES, sanitizeLeafFilename } from "../assets/resource";
import { inspectTexture, textureFormat } from "../assets/texture";

const MAX_PIXELS = 2_000_000;

export type TextureChannel = "rgb" | "red" | "green" | "blue" | "alpha";

interface TexturePixels {
  width: number;
  height: number;
  levels: number;
  pixels: Uint8ClampedArray<ArrayBuffer> | Float32Array;
  encoding: "srgb" | "linear8" | "hdr";
}

function checkPixels(width: number, height: number) {
  if (
    width < 1 ||
    height < 1 ||
    width > 4096 ||
    height > 4096 ||
    width * height > MAX_PIXELS
  )
    throw new RangeError("texture preview budget");
}

export async function texturePixels(
  blob: Blob,
  level: number | { width: number; height: number },
  signal: AbortSignal,
): Promise<TexturePixels> {
  if (blob.size > MAX_ASSET_BYTES) throw new RangeError("texture bytes");
  signal.throwIfAborted();
  const bytes = new Uint8Array(await blob.arrayBuffer());
  signal.throwIfAborted();
  const special = textureFormat(blob.type);
  if (special) {
    const texture = inspectTexture(bytes, special);
    if (texture.validationStatus !== "validated_payload")
      throw new Error("texture preview unavailable");
    if (special === "hdr") {
      checkPixels(texture.width, texture.height);
      const [{ HDRLoader }, { FloatType }] = await Promise.all([
        import("three/addons/loaders/HDRLoader.js"),
        import("three"),
      ]);
      signal.throwIfAborted();
      const decoded = new HDRLoader()
        .setDataType(FloatType)
        .parse(bytes.buffer);
      if (
        !decoded ||
        !(decoded.data instanceof Float32Array) ||
        decoded.width !== texture.width ||
        decoded.height !== texture.height ||
        decoded.data.length !== texture.width * texture.height * 4
      )
        throw new Error("invalid HDR pixels");
      return {
        width: decoded.width,
        height: decoded.height,
        pixels: decoded.data,
        levels: 1,
        encoding: "hdr",
      };
    }
    if (typeof level !== "number") {
      const scale = Math.min(
        1,
        level.width / texture.width,
        level.height / texture.height,
      );
      level = Math.min(texture.levels - 1, Math.floor(Math.log2(1 / scale)));
    }
    const view = new DataView(bytes.buffer);
    const vk = view.getUint32(12, true);
    if (
      (vk !== 37 && vk !== 43) ||
      view.getUint32(44, true) !== 0 ||
      texture.faces !== 1 ||
      texture.layers !== 1 ||
      view.getUint32(28, true) !== 0 ||
      !Number.isSafeInteger(level) ||
      level < 0 ||
      level >= texture.levels
    )
      throw new Error("KTX2 preview requires a 2D uncompressed RGBA8 texture");
    const width = Math.max(1, Math.floor(texture.width / 2 ** level));
    const height = Math.max(1, Math.floor(texture.height / 2 ** level));
    checkPixels(width, height);
    const start = view.getBigUint64(80 + level * 24, true);
    const size = view.getBigUint64(88 + level * 24, true);
    if (
      size !== BigInt(width * height * 4) ||
      start + size > BigInt(bytes.length)
    )
      throw new Error("invalid KTX2 mip");
    return {
      width,
      height,
      levels: texture.levels,
      pixels: new Uint8ClampedArray(
        bytes.slice(Number(start), Number(start + size)),
      ),
      encoding: vk === 43 ? "srgb" : "linear8",
    };
  }
  const format = imageFormat(blob.type);
  const dimensions =
    format && format !== "svg" ? parseRasterDimensions(bytes, format) : null;
  if (!dimensions) throw new Error("texture dimensions unavailable");
  checkPixels(dimensions.width, dimensions.height);
  const image = await createImageBitmap(blob);
  try {
    signal.throwIfAborted();
    const { width, height } = image;
    checkPixels(width, height);
    const canvas = new OffscreenCanvas(width, height);
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("canvas unavailable");
    ctx.drawImage(image, 0, 0);
    return {
      width,
      height,
      levels: 1,
      encoding: "srgb",
      pixels: new Uint8ClampedArray(ctx.getImageData(0, 0, width, height).data),
    };
  } finally {
    image.close();
  }
}

function srgb(channel: number): number {
  return (
    255 *
    (channel <= 0.0031308
      ? 12.92 * channel
      : 1.055 * channel ** (1 / 2.4) - 0.055)
  );
}

export function projectTexture(
  texture: TexturePixels,
  channel: TextureChannel,
  exposure: number,
) {
  const derived = new Uint8ClampedArray(texture.pixels.length);
  const scale = 2 ** exposure;
  const selected = { rgb: 0, red: 0, green: 1, blue: 2, alpha: 3 }[channel];
  const readColor =
    texture.encoding === "hdr"
      ? (value: number) => srgb(1 - Math.exp(-Math.max(0, value) * scale))
      : texture.encoding === "linear8"
        ? (value: number) => srgb(value / 255)
        : (value: number) => value;
  for (let offset = 0; offset < derived.length; offset += 4) {
    const alpha =
      texture.encoding === "hdr" ? 255 : (texture.pixels[offset + 3] ?? 0);
    if (channel === "rgb") {
      for (let index = 0; index < 3; index++)
        derived[offset + index] = readColor(
          texture.pixels[offset + index] ?? 0,
        );
      derived[offset + 3] = alpha;
    } else {
      const value =
        channel === "alpha"
          ? alpha
          : readColor(texture.pixels[offset + selected] ?? 0);
      derived[offset] = derived[offset + 1] = derived[offset + 2] = value;
      derived[offset + 3] = 255;
    }
  }
  return derived;
}

/** A derived PNG is named independently of the source and its format. */
export function textureSnapshotFilename(
  name: string,
  channel: TextureChannel,
  level: number,
  frame?: number,
): string {
  const stem = sanitizeLeafFilename(name).replace(/\.[^.]+$/, "");
  const mip = level > 0 ? `-mip${level}` : "";
  const index =
    frame === undefined ? "" : `-frame${String(frame + 1).padStart(3, "0")}`;
  return `${stem.slice(0, 70)}-${channel}${mip}${index}.png`;
}
