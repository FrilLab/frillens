import {
  Box3,
  BufferAttribute,
  BufferGeometry,
  type CompressedPixelFormat,
  CompressedTexture,
  DataTexture,
  ImageBitmapLoader,
  Line,
  LinearSRGBColorSpace,
  LoadingManager,
  Material,
  Mesh,
  Object3D,
  Points,
  SkinnedMesh,
  SRGBColorSpace,
  Texture,
  Vector3,
} from "three";
import type { DRACOLoader } from "three/addons/loaders/DRACOLoader.js";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import type { KTX2Loader } from "three/addons/loaders/KTX2Loader.js";
import type { DracoPrimitive } from "../../types/local-decoder";
import { base64Bytes } from "../assets/base64";
import { basisTextureLayout } from "../assets/basis-texture";
import type { RenderAdmission } from "../assets/model";
import { MAX_MEDIA_BYTES } from "../assets/resource";
import {
  compressedTextureMinFilter,
  type GpuTextureCapabilities,
  selectBasisTarget,
  selectMipStartLevel,
  THREE_COMPRESSED_FORMAT,
} from "./gpu-formats";
import { localDecoder } from "./local-decoder";

export interface LocalModelLoadOptions {
  gpuCapabilities?: GpuTextureCapabilities;
  maxTextureDimension?: number;
  geometryOnly?: boolean;
  /** Share of the model's meshes and textures that are ready, from 0 to 1. */
  onProgress?: ((fraction: number) => void) | undefined;
}

function stripTexturesForGeometryOnly(model: Record<string, unknown>) {
  model.images = [];
  model.textures = [];
  if (Array.isArray(model.materials)) {
    for (const raw of model.materials) {
      if (!raw || typeof raw !== "object") continue;
      const mat = raw as Record<string, unknown>;
      delete mat.normalTexture;
      delete mat.occlusionTexture;
      // The factor scales the map. Without the map a white factor would
      // become uniform white emission and obscure all geometry and lighting.
      if (mat.emissiveTexture !== undefined) delete mat.emissiveFactor;
      delete mat.emissiveTexture;
      if (
        mat.pbrMetallicRoughness &&
        typeof mat.pbrMetallicRoughness === "object"
      ) {
        const pbr = mat.pbrMetallicRoughness as Record<string, unknown>;
        delete pbr.baseColorTexture;
        delete pbr.metallicRoughnessTexture;
      }
      if (mat.extensions && typeof mat.extensions === "object") {
        delete mat.extensions;
      }
    }
  }
}

function disposeModel(resources: Iterable<unknown>, images: Set<ImageBitmap>) {
  const geometries = new Set<BufferGeometry>();
  const materials = new Set<Material>();
  const textures = new Set<Texture>();
  const skeletons = new Set<SkinnedMesh["skeleton"]>();
  function collectMaterial(material: Material) {
    materials.add(material);
    for (const value of Object.values(material))
      if (value instanceof Texture) textures.add(value);
  }
  for (const resource of resources) {
    if (resource instanceof Material) collectMaterial(resource);
    if (resource instanceof Texture) textures.add(resource);
    if (resource instanceof BufferGeometry) geometries.add(resource);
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

function localizeModelResources(
  model: {
    buffers?: Array<{ uri?: string }>;
    images?: Array<{ uri?: string }>;
  },
  urls: Set<string>,
) {
  // Admission established the dependency MIME allowlist and byte budget.
  // Pass local handles to the loader to keep original data URLs out of logs.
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
  signal: AbortSignal,
  admission: Extract<RenderAdmission, { allowed: true }>,
  options?: LocalModelLoadOptions,
) {
  const urls = new Set<string>();
  const geometryOnly = Boolean(options?.geometryOnly || admission.geometryOnly);
  const compressed =
    admission.draco || (admission.basis && !geometryOnly)
      ? localDecoder(signal)
      : null;
  const dracoPlans = new WeakMap<ArrayBuffer, DracoPrimitive>();
  let textureFailed = false;
  const pending = new Set<Promise<unknown>>();
  const resources = new Set<unknown>();
  const resizedImages = new Set<ImageBitmap>();
  const dispose = () => {
    disposeModel(resources, resizedImages);
    resources.clear();
    resizedImages.clear();
  };
  try {
    const loader = assetLoader(urls);
    if (compressed && admission.draco) {
      // GLTFLoader calls only preload and decodeDracoFile on its Draco adapter.
      const adapter = {
        preload() {},
        decodeDracoFile(
          bytes: ArrayBuffer,
          onLoad: (geometry: BufferGeometry) => void,
          _attributeIds: object,
          _attributeTypes: object,
          _colorSpace: string,
          onError: (reason: unknown) => void,
        ) {
          const primitive = dracoPlans.get(bytes);
          if (!primitive) return onError(new Error("Invalid Draco bufferView"));
          void compressed
            .run({ kind: "draco", bytes, primitive })
            .then((result) => {
              signal.throwIfAborted();
              const geometry = new BufferGeometry();
              geometry.setIndex(new BufferAttribute(result.index, 1));
              for (const { name, components, values } of result.attributes)
                geometry.setAttribute(
                  name,
                  new BufferAttribute(values, components),
                );
              resources.add(geometry);
              onLoad(geometry);
            })
            .catch(onError);
        },
      };
      loader.setDRACOLoader(adapter as unknown as DRACOLoader);
    }
    if (compressed && admission.basis && !geometryOnly) {
      const { maxPixels } = admission.basis;
      const fail = (onError: (reason: unknown) => void, error: unknown) => {
        textureFailed = true;
        onError(error);
      };
      // The parser supplies only preflighted embedded bufferViews to parse.
      // load is a fail-closed guard against any URL request by the loader.
      const adapter = {
        isKTX2Loader: true,
        load(
          _url: string,
          _onLoad: unknown,
          _progress: unknown,
          onError: (reason: unknown) => void,
        ) {
          fail(onError, new Error("External Basis dependency"));
        },
        parse(
          bytes: ArrayBuffer,
          onLoad: (texture: DataTexture | CompressedTexture) => void,
          onError: (reason: unknown) => void,
        ) {
          const target = selectBasisTarget(options?.gpuCapabilities);
          let minLevel = 0;
          if (options?.maxTextureDimension) {
            try {
              const layout = basisTextureLayout(
                new Uint8Array(bytes),
                maxPixels,
              );
              minLevel = selectMipStartLevel(
                layout.mips,
                options.maxTextureDimension,
              );
            } catch {
              minLevel = 0;
            }
          }
          const runDecode = (decodeTarget: typeof target) =>
            compressed.run({
              kind: "basis",
              bytes,
              maxPixels,
              minLevel,
              target: decodeTarget,
            });
          void runDecode(target)
            .catch(() =>
              target !== "rgba32"
                ? runDecode("rgba32")
                : Promise.reject(new Error("Basis decode failed")),
            )
            .then((result) => {
              signal.throwIfAborted();
              const base = result.mips[0];
              if (!base) throw new Error("Empty Basis output");
              const compressedFormat = THREE_COMPRESSED_FORMAT[result.target];
              let texture: DataTexture | CompressedTexture;
              if (
                result.target !== "rgba32" &&
                compressedFormat !== undefined
              ) {
                texture = new CompressedTexture(
                  result.mips.map(({ width, height, pixels }) => ({
                    width,
                    height,
                    data: pixels,
                  })),
                  base.width,
                  base.height,
                  compressedFormat as CompressedPixelFormat,
                );
                texture.minFilter = compressedTextureMinFilter(
                  result.mips.length,
                );
              } else {
                texture = new DataTexture(base.pixels, base.width, base.height);
                if (result.mips.length > 1)
                  texture.mipmaps = result.mips.map(
                    ({ width, height, pixels }) => ({
                      width,
                      height,
                      data: pixels,
                    }),
                  );
              }
              texture.colorSpace = result.srgb
                ? SRGBColorSpace
                : LinearSRGBColorSpace;
              texture.needsUpdate = true;
              resources.add(texture);
              onLoad(texture);
            })
            .catch((error) => fail(onError, error));
        },
      };
      loader.setKTX2Loader(adapter as unknown as KTX2Loader);
    }
    // Both GLB and glTF can embed data URIs.
    // GLTFLoader can reject a root Promise.all before sibling decoders settle.
    // Track parser dependencies through settlement before freeing local URLs
    // or letting the thumbnail lane start another decode.
    loader.register((parser) => {
      if (geometryOnly) {
        stripTexturesForGeometryOnly(parser.json as Record<string, unknown>);
      }
      localizeModelResources(parser.json, urls);
      const resizeLimit =
        admission.textureLimit ??
        (options?.maxTextureDimension &&
          Math.min(
            options.maxTextureDimension,
            Object.keys(admission.resizeRaster ?? {}).length > 8 ? 128 : 256,
          ));
      if (!geometryOnly && admission.resizeRaster && resizeLimit) {
        const plan = admission.resizeRaster;
        const limit = resizeLimit;
        let lane = Promise.resolve();
        const loadImage = parser.loadImageSource.bind(parser);
        parser.loadImageSource = (index, originalLoader) => {
          const dimensions = plan[index];
          if (!dimensions || !("isImageBitmapLoader" in originalLoader)) {
            return loadImage(index, originalLoader);
          }
          const { width, height } = dimensions;
          const scale = Math.min(1, limit / Math.max(width, height));
          const resized = new ImageBitmapLoader(originalLoader.manager);
          resized.load = (url, onLoad, _progress, onError) => {
            const work = lane.then(async () => {
              signal.throwIfAborted();
              const local = resized.manager.resolveURL(url);
              const response = await fetch(local, { signal });
              const bitmap = await createImageBitmap(await response.blob(), {
                resizeWidth: Math.max(1, Math.round(width * scale)),
                resizeHeight: Math.max(1, Math.round(height * scale)),
                resizeQuality: "high",
                premultiplyAlpha: "none",
                colorSpaceConversion: "none",
              });
              resizedImages.add(bitmap);
              signal.throwIfAborted();
              onLoad?.(bitmap);
            });
            lane = work.catch((error) => {
              textureFailed = true;
              onError?.(error);
            });
          };
          return loadImage(index, resized);
        };
      }
      const original = parser.getDependency.bind(parser);
      const tracked = new WeakSet<Promise<unknown>>();
      const { meshes, textures } = parser.json as Record<string, unknown>;
      const parts = [meshes, textures].reduce<number>(
        (sum, list) => sum + (Array.isArray(list) ? list.length : 0),
        0,
      );
      let ready = 0;
      parser.getDependency = (type, index) => {
        const work = original(type, index);
        const plan =
          type === "bufferView" ? admission.draco?.[index] : undefined;
        if (plan) {
          // Register the plan before GLTFLoader can request the decoded mesh.
          void work.then(
            (value: unknown) => {
              if (value instanceof ArrayBuffer) dracoPlans.set(value, plan);
            },
            () => {},
          );
        }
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
              if (type === "mesh" || type === "texture")
                options?.onProgress?.(Math.min(1, ++ready / parts));
            },
            () => pending.delete(work),
          );
        }
        return work;
      };
      return { name: "FrilLensLocalResources" };
    });
    if (admission.meshopt) {
      const { MeshoptDecoder } = await import(
        "three/addons/libs/meshopt_decoder.module.js"
      );
      await MeshoptDecoder.ready;
      signal.throwIfAborted();
      if (!MeshoptDecoder.supported) throw new Error("Meshopt unavailable");
      loader.setMeshoptDecoder(MeshoptDecoder);
    }
    if (blob.size <= 0 || blob.size > MAX_MEDIA_BYTES) {
      throw new RangeError("model buffer budget");
    }
    const bytes = await blob.arrayBuffer();
    signal.throwIfAborted();
    const model = await loader.parseAsync(bytes, "");
    for (const scene of model.scenes) resources.add(scene);
    if (textureFailed) throw new Error("Basis texture decode failed");
    signal.throwIfAborted();
    return { model, dispose };
  } catch (error) {
    while (pending.size) await Promise.allSettled([...pending]);
    dispose();
    throw error;
  } finally {
    compressed?.close();
    for (const url of urls) URL.revokeObjectURL(url);
  }
}
