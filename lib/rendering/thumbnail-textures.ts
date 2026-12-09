import {
  InstancedMesh,
  Mesh,
  type Object3D,
  SkinnedMesh,
  Texture,
} from "three";

/** Downsize admitted raster textures before GPU upload. Compressed and data
 * textures keep their existing decoder-selected mip levels.
 */
export function resizeThumbnailTextures(
  scene: Object3D,
  maxDimension: number,
  signal: AbortSignal,
  retiredImages: Set<ImageBitmap>,
) {
  const textures = new Set<Texture>();
  scene.traverse((node) => {
    if (!(node instanceof Mesh)) return;
    for (const material of Array.isArray(node.material)
      ? node.material
      : [node.material]) {
      for (const value of Object.values(material)) {
        if (value instanceof Texture) textures.add(value);
      }
    }
  });
  const limit = Math.min(maxDimension, textures.size > 8 ? 128 : 256);
  for (const texture of textures) {
    signal.throwIfAborted();
    const image: unknown = texture.image;
    if (!(image instanceof ImageBitmap || image instanceof HTMLImageElement)) {
      continue;
    }
    const width =
      image instanceof HTMLImageElement ? image.naturalWidth : image.width;
    const height =
      image instanceof HTMLImageElement ? image.naturalHeight : image.height;
    if (!width || !height || Math.max(width, height) <= limit) continue;
    const scale = limit / Math.max(width, height);
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(width * scale));
    canvas.height = Math.max(1, Math.round(height * scale));
    const ctx = canvas.getContext("2d");
    if (!ctx) continue;
    ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
    if (image instanceof ImageBitmap) retiredImages.add(image);
    texture.image = canvas;
  }
  // Clones may share the same Three.js Source; refresh every consumer.
  for (const texture of textures) texture.needsUpdate = true;
}

export function allowsWireframeFallback(scene: Object3D) {
  let entries = 0;
  let meshes = 0;
  let unsupported = false;
  scene.traverse((node) => {
    if (!(node instanceof Mesh)) return;
    if (node instanceof InstancedMesh || node instanceof SkinnedMesh) {
      unsupported = true;
      return;
    }
    meshes++;
    entries +=
      node.geometry.index?.count ??
      node.geometry.getAttribute("position")?.count ??
      0;
  });
  return !unsupported && meshes > 0 && entries > 0 && entries <= 300_000;
}
