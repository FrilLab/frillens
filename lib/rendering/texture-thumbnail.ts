import {
  THUMBNAIL_HEIGHT as height,
  THUMBNAIL_WIDTH as width,
} from "../assets/thumbnail-queue";
import { projectTexture, texturePixels } from "./texture-view";

export async function renderTextureThumbnail(
  blob: Blob,
  signal: AbortSignal,
): Promise<Blob> {
  const texture = await texturePixels(blob, { width, height }, signal);
  signal.throwIfAborted();
  const source = new OffscreenCanvas(texture.width, texture.height);
  const target = new OffscreenCanvas(width, height);
  try {
    const pixels = source.getContext("2d");
    const output = target.getContext("2d");
    if (!pixels || !output) throw new Error("texture canvas unavailable");
    pixels.putImageData(
      new ImageData(
        projectTexture(texture, "rgb", 0),
        texture.width,
        texture.height,
      ),
      0,
      0,
    );
    const original = texture.sourceSize ?? texture;
    const scale = Math.min(width / original.width, height / original.height);
    const w = Math.max(1, Math.round(original.width * scale));
    const h = Math.max(1, Math.round(original.height * scale));
    output.drawImage(source, (width - w) / 2, (height - h) / 2, w, h);
    const png = await target.convertToBlob({ type: "image/png" });
    signal.throwIfAborted();
    return png;
  } finally {
    source.width = source.height = 0;
    target.width = target.height = 0;
  }
}
