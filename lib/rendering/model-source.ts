import {
  Box3,
  type BufferGeometry,
  Line,
  LoadingManager,
  Material,
  Mesh,
  Object3D,
  Points,
  SkinnedMesh,
  Texture,
  Vector3,
} from "three";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import type { ModelFormat } from "../../types/asset";
import { base64Bytes } from "../assets/base64";

function disposeModel(resources: Iterable<unknown>) {
  const geometries = new Set<BufferGeometry>();
  const materials = new Set<Material>();
  const textures = new Set<Texture>();
  const skeletons = new Set<SkinnedMesh["skeleton"]>();
  const images = new Set<ImageBitmap>();
  function collectMaterial(material: Material) {
    materials.add(material);
    for (const value of Object.values(material))
      if (value instanceof Texture) textures.add(value);
  }
  for (const resource of resources) {
    if (resource instanceof Material) collectMaterial(resource);
    if (resource instanceof Texture) textures.add(resource);
    if (!(resource instanceof Object3D)) continue;
    resource.traverse((node) => {
      if (
        !(
          node instanceof Mesh ||
          node instanceof Line ||
          node instanceof Points
        )
      )
        return;
      geometries.add(node.geometry);
      for (const material of Array.isArray(node.material)
        ? node.material
        : [node.material]) {
        collectMaterial(material);
      }
      if (node instanceof SkinnedMesh) skeletons.add(node.skeleton);
    });
  }
  for (const geometry of geometries) geometry.dispose();
  for (const material of materials) material.dispose();
  for (const texture of textures) {
    if (texture.image instanceof ImageBitmap) images.add(texture.image);
    texture.dispose();
  }
  for (const image of images) image.close();
  for (const skeleton of skeletons) skeleton.dispose();
}

function assetLoader(urls: Set<string>) {
  const manager = new LoadingManager();
  manager.setURLModifier((url) => {
    if (url.startsWith(`blob:${location.origin}/`)) {
      // Model admission disallows authored Blob URLs. These URLs are generated
      // by GLTFLoader from the validated embedded image bufferViews.
      urls.add(url);
      return url;
    }
    if (
      /^data:(?:image\/(?:png|jpeg|webp)|application\/(?:octet-stream|gltf-buffer));base64,/i.test(
        url,
      )
    )
      return url;
    throw new Error("unresolved model dependency");
  });
  return new GLTFLoader(manager);
}

function localizeModel(
  data: ArrayBuffer,
  format: ModelFormat,
  urls: Set<string>,
) {
  if (format === "glb") return data;
  // Admission established the dependency MIME allowlist and byte budget.
  // Pass local handles to the loader to keep original data URLs out of logs.
  const model = JSON.parse(new TextDecoder().decode(data)) as {
    buffers?: Array<{ uri?: string }>;
    images?: Array<{ uri?: string }>;
  };
  for (const resource of [...(model.buffers ?? []), ...(model.images ?? [])]) {
    if (!resource.uri) continue;
    const comma = resource.uri.indexOf(",");
    const mime = resource.uri.slice(5, comma).split(";", 1)[0] ?? "";
    const blob = new Blob([base64Bytes(resource.uri.slice(comma + 1))], {
      type: mime,
    });
    resource.uri = URL.createObjectURL(blob);
    urls.add(resource.uri);
  }
  return JSON.stringify(model);
}

export function modelBounds(scene: Object3D) {
  const bounds = new Box3().setFromObject(scene);
  const size = bounds.getSize(new Vector3()).length();
  const center = bounds.getCenter(new Vector3());
  if (
    !Number.isFinite(size) ||
    size <= 0 ||
    size > 1e12 ||
    !center
      .toArray()
      .every((axis) => Number.isFinite(axis) && Math.abs(axis) < 1e12)
  ) {
    throw new Error("invalid model bounds");
  }
  return { bounds, center, size };
}

export async function loadLocalModel(
  blob: Blob,
  format: ModelFormat,
  signal: AbortSignal,
  meshopt: boolean,
) {
  const urls = new Set<string>();
  const pending = new Set<Promise<unknown>>();
  const resources = new Set<unknown>();
  const dispose = () => {
    disposeModel(resources);
    resources.clear();
  };
  try {
    const loader = assetLoader(urls);
    // GLTFLoader can reject a root Promise.all before sibling decoders settle.
    // Track parser dependencies through settlement before freeing local URLs
    // or letting the thumbnail lane start another decode.
    loader.register((parser) => {
      const original = parser.getDependency.bind(parser);
      const tracked = new WeakSet<Promise<unknown>>();
      parser.getDependency = (type, index) => {
        const work = original(type, index);
        if (!tracked.has(work)) {
          tracked.add(work);
          pending.add(work);
          void work.then(
            (value: unknown) => {
              if (
                value instanceof Object3D ||
                value instanceof Material ||
                value instanceof Texture
              )
                resources.add(value);
              pending.delete(work);
            },
            () => pending.delete(work),
          );
        }
        return work;
      };
      return { name: "FrilLensLocalResources" };
    });
    if (meshopt) {
      const { MeshoptDecoder } = await import(
        "three/addons/libs/meshopt_decoder.module.js"
      );
      await MeshoptDecoder.ready;
      signal.throwIfAborted();
      if (!MeshoptDecoder.supported) throw new Error("Meshopt unavailable");
      loader.setMeshoptDecoder(MeshoptDecoder);
    }
    const bytes = await blob.arrayBuffer();
    signal.throwIfAborted();
    const model = await loader.parseAsync(
      localizeModel(bytes, format, urls),
      "",
    );
    for (const scene of model.scenes) resources.add(scene);
    signal.throwIfAborted();
    return { model, dispose };
  } catch (error) {
    while (pending.size) await Promise.allSettled([...pending]);
    dispose();
    throw error;
  } finally {
    for (const url of urls) URL.revokeObjectURL(url);
  }
}
