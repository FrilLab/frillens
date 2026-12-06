import {
  ACESFilmicToneMapping,
  BoxGeometry,
  type BufferGeometry,
  DataTexture,
  DirectionalLight,
  DoubleSide,
  EquirectangularReflectionMapping,
  FloatType,
  LinearFilter,
  LinearSRGBColorSpace,
  Mesh,
  MeshStandardMaterial,
  NoColorSpace,
  PerspectiveCamera,
  PlaneGeometry,
  PMREMGenerator,
  RGBAFormat,
  Scene,
  SphereGeometry,
  SRGBColorSpace,
  UnsignedByteType,
  WebGLRenderer,
} from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { RoomEnvironment } from "three/addons/environments/RoomEnvironment.js";
import type { Asset } from "../../types/asset";
import type { SemanticClassification } from "../../types/semantic";
import type { TexturePixels } from "./texture-view";

export const MATERIAL_MODES = [
  "baseColor",
  "normal",
  "metallicRoughness",
  "occlusion",
  "orm",
  "emissive",
  "roughness",
  "metalness",
  "displacement",
  "opacity",
] as const;
export type MaterialMode = (typeof MATERIAL_MODES)[number];

export const MATERIAL_GEOMETRIES = ["sphere", "cube", "plane"] as const;
export type MaterialGeometry = (typeof MATERIAL_GEOMETRIES)[number];

export interface PbrMaterialMaps {
  baseColor?: TexturePixels;
  normal?: TexturePixels;
  roughness?: TexturePixels;
  metalness?: TexturePixels;
  ambientOcclusion?: TexturePixels;
  displacement?: TexturePixels;
  emissive?: TexturePixels;
  opacity?: TexturePixels;
  orm?: TexturePixels;
  bump?: TexturePixels;
}

export function defaultMaterialMode(
  usages: Asset["textureUsage"],
  semantic?: SemanticClassification,
  textureRole?: Asset["textureRole"],
): MaterialMode {
  const first = usages?.[0];
  if (first) {
    if (
      usages?.some(
        (usage) =>
          usage.role === "Metallic / Roughness" &&
          usages.some(
            (other) =>
              other.modelAssetId === usage.modelAssetId &&
              other.materialIndex === usage.materialIndex &&
              other.imageIndex === usage.imageIndex &&
              other.role === "Occlusion",
          ),
      )
    )
      return "orm";
    switch (first.role) {
      case "Normal":
        return "normal";
      case "Metallic / Roughness":
        return "metallicRoughness";
      case "Occlusion":
        return "occlusion";
      case "Emissive":
        return "emissive";
      default:
        return "baseColor";
    }
  }
  switch (semantic?.textureMapType) {
    case "normal":
      return "normal";
    case "roughness":
      return "roughness";
    case "metalness":
      return "metalness";
    case "ambient_occlusion":
      return "occlusion";
    case "orm":
      return "orm";
    case "packed":
      return "metallicRoughness";
    case "displacement":
    case "height":
      return "displacement";
    case "emissive":
      return "emissive";
    case "opacity":
      return "opacity";
    default:
      break;
  }
  switch (textureRole) {
    case "normal":
      return "normal";
    case "roughness":
      return "roughness";
    case "metalness":
      return "metalness";
    case "ambient_occlusion":
      return "occlusion";
    case "packed":
      return "orm";
    case "displacement":
      return "displacement";
    case "emissive":
      return "emissive";
    default:
      return "baseColor";
  }
}

function createValidatedDataTexture(
  texture: TexturePixels,
  isColor: boolean,
): DataTexture {
  const { width, height, pixels, encoding } = texture;
  if (
    !Number.isSafeInteger(width) ||
    !Number.isSafeInteger(height) ||
    width < 1 ||
    height < 1 ||
    width > 4096 ||
    height > 4096 ||
    width * height > 2_000_000 ||
    !(pixels instanceof Uint8ClampedArray) ||
    pixels.length !== width * height * 4 ||
    encoding === "hdr"
  ) {
    throw new RangeError("material preview budget");
  }
  const map = new DataTexture(
    new Uint8Array(pixels.buffer, pixels.byteOffset, pixels.byteLength),
    width,
    height,
    RGBAFormat,
    UnsignedByteType,
  );
  map.flipY = true;
  map.minFilter = LinearFilter;
  map.magFilter = LinearFilter;
  map.generateMipmaps = false;
  map.colorSpace = isColor
    ? encoding === "srgb"
      ? SRGBColorSpace
      : LinearSRGBColorSpace
    : NoColorSpace;
  map.needsUpdate = true;
  return map;
}

export function createPreviewGeometry(kind: MaterialGeometry): BufferGeometry {
  let geometry: BufferGeometry;
  switch (kind) {
    case "cube":
      geometry = new BoxGeometry(1.5, 1.5, 1.5, 32, 32, 32);
      break;
    case "plane":
      geometry = new PlaneGeometry(2.1, 2.1, 48, 48);
      break;
    default:
      geometry = new SphereGeometry(1, 64, 48);
      break;
  }
  const uv = geometry.getAttribute("uv");
  if (uv && !geometry.getAttribute("uv1")) {
    geometry.setAttribute("uv1", uv);
  }
  return geometry;
}

/** Reuse the Inspector's bounded decoded bytes, not its projected snapshot. */
export function createMaterialSample(
  texture: TexturePixels,
  mode: MaterialMode,
) {
  const map = createValidatedDataTexture(
    texture,
    mode === "baseColor" || mode === "emissive",
  );
  const material = new MeshStandardMaterial({
    color: mode === "baseColor" ? 0xffffff : 0xb0b0b0,
    roughness: 0.55,
    metalness: 0,
  });
  if (mode === "baseColor") material.map = map;
  if (mode === "normal") material.normalMap = map;
  if (mode === "roughness") {
    material.roughness = 1;
    material.roughnessMap = map;
  }
  if (mode === "metalness") {
    material.metalness = 1;
    material.metalnessMap = map;
  }
  if (mode === "metallicRoughness" || mode === "orm") {
    material.roughness = 1;
    material.metalness = 1;
    material.roughnessMap = map;
    material.metalnessMap = map;
  }
  if (mode === "occlusion" || mode === "orm") material.aoMap = map;
  if (mode === "displacement") {
    material.displacementMap = map;
    material.displacementScale = 0.08;
    material.displacementBias = -0.04;
  }
  if (mode === "opacity") {
    material.alphaMap = map;
    material.transparent = true;
    material.side = DoubleSide;
  }
  if (mode === "emissive") {
    material.emissive.setHex(0xffffff);
    material.emissiveMap = map;
    material.color.setHex(0x252525);
  }
  return { map, material };
}

/**
 * Create a physically based Three.js material combining any available subset of PBR maps.
 * Uses sRGB/linear color space for color slots (baseColor, emissive) and NoColorSpace for data slots.
 * Disposes partially created textures if any map fails validation.
 */
export function createPbrMaterialSample(maps: PbrMaterialMaps) {
  const textures: DataTexture[] = [];
  try {
    const material = new MeshStandardMaterial({
      color: maps.baseColor ? 0xffffff : 0xb0b0b0,
      roughness: maps.roughness || maps.orm ? 1 : 0.55,
      metalness: maps.metalness || maps.orm ? 1 : 0,
    });

    if (maps.baseColor) {
      const t = createValidatedDataTexture(maps.baseColor, true);
      textures.push(t);
      material.map = t;
    }
    if (maps.normal) {
      const t = createValidatedDataTexture(maps.normal, false);
      textures.push(t);
      material.normalMap = t;
    }
    if (maps.orm) {
      const t = createValidatedDataTexture(maps.orm, false);
      textures.push(t);
      material.roughnessMap = t;
      material.metalnessMap = t;
      material.aoMap = t;
    }
    if (maps.roughness) {
      const t = createValidatedDataTexture(maps.roughness, false);
      textures.push(t);
      material.roughnessMap = t;
      material.roughness = 1;
    }
    if (maps.metalness) {
      const t = createValidatedDataTexture(maps.metalness, false);
      textures.push(t);
      material.metalnessMap = t;
      material.metalness = 1;
    }
    if (maps.ambientOcclusion) {
      const t = createValidatedDataTexture(maps.ambientOcclusion, false);
      textures.push(t);
      material.aoMap = t;
    }
    if (maps.displacement) {
      const t = createValidatedDataTexture(maps.displacement, false);
      textures.push(t);
      material.displacementMap = t;
      material.displacementScale = 0.08;
      material.displacementBias = -0.04;
    }
    if (maps.bump && !maps.normal) {
      const t = createValidatedDataTexture(maps.bump, false);
      textures.push(t);
      material.bumpMap = t;
      material.bumpScale = 0.04;
    }
    if (maps.emissive) {
      const t = createValidatedDataTexture(maps.emissive, true);
      textures.push(t);
      material.emissive.setHex(0xffffff);
      material.emissiveMap = t;
      if (!maps.baseColor) material.color.setHex(0x252525);
    }
    if (maps.opacity) {
      const t = createValidatedDataTexture(maps.opacity, false);
      textures.push(t);
      material.alphaMap = t;
      material.transparent = true;
      material.side = DoubleSide;
    }

    if (textures.length === 0) {
      material.dispose();
      throw new RangeError("material preview empty");
    }

    return {
      textures,
      material,
      dispose() {
        for (const t of textures) t.dispose();
        material.dispose();
      },
    };
  } catch (error) {
    for (const t of textures) t.dispose();
    throw error;
  }
}

function mountMaterialPreviewScene(
  host: HTMLElement,
  initialMaterial: MeshStandardMaterial,
  initialGeometry: MaterialGeometry,
  signal: AbortSignal,
  onError: () => void,
  onDisposeExtra: () => void,
  hdrEnv?: { texture: TexturePixels; exposure: number },
) {
  signal.throwIfAborted();
  const isHdrEnv = Boolean(hdrEnv);
  let geometry = createPreviewGeometry(initialGeometry);
  const scene = new Scene();
  const camera = new PerspectiveCamera(40, 1, 0.1, 20);
  camera.position.set(0, 0, 3.6);
  const light = new DirectionalLight(0xffffff, isHdrEnv ? 0.25 : 2);
  light.position.set(3, 4, 4);
  const mesh = new Mesh(geometry, initialMaterial);
  scene.add(mesh, light);
  let renderer: WebGLRenderer | undefined;
  let controls: OrbitControls | undefined;
  let environment: ReturnType<PMREMGenerator["fromScene"]> | undefined;
  let disposed = false;
  let frame = 0;
  let visible = true;
  let observer: IntersectionObserver | undefined;

  function requestFrame() {
    if (!disposed && visible && !document.hidden && !frame)
      frame = requestAnimationFrame(draw);
  }

  function draw() {
    frame = 0;
    if (disposed || !visible || document.hidden) return;
    try {
      renderer?.render(scene, camera);
    } catch {
      fail();
    }
  }

  function visibility() {
    if (!visible || document.hidden) {
      cancelAnimationFrame(frame);
      frame = 0;
    } else requestFrame();
  }

  function fail() {
    dispose();
    if (!signal.aborted) onError();
  }

  function lost(event: Event) {
    event.preventDefault();
    fail();
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    signal.removeEventListener("abort", dispose);
    document.removeEventListener("visibilitychange", visibility);
    observer?.disconnect();
    cancelAnimationFrame(frame);
    controls?.removeEventListener("change", requestFrame);
    controls?.dispose();
    onDisposeExtra();
    geometry.dispose();
    environment?.dispose();
    if (renderer) {
      const canvas = renderer.domElement;
      canvas.removeEventListener("webglcontextlost", lost);
      renderer.dispose();
      renderer.forceContextLoss();
      canvas.remove();
    }
  }

  try {
    renderer = new WebGLRenderer({ alpha: !isHdrEnv, antialias: true });
    renderer.setPixelRatio(1);
    renderer.setSize(320, 320, false);
    if (hdrEnv) {
      renderer.toneMapping = ACESFilmicToneMapping;
      renderer.toneMappingExposure = 2 ** hdrEnv.exposure;
    }
    const canvas = renderer.domElement;
    canvas.className = "block h-full w-full touch-none";
    canvas.tabIndex = 0;
    canvas.setAttribute("aria-label", host.getAttribute("aria-label") ?? "");
    canvas.addEventListener("webglcontextlost", lost);
    const generator = new PMREMGenerator(renderer);
    if (hdrEnv) {
      const hdrTex = new DataTexture(
        hdrEnv.texture.pixels as Float32Array,
        hdrEnv.texture.width,
        hdrEnv.texture.height,
        RGBAFormat,
        FloatType,
      );
      hdrTex.mapping = EquirectangularReflectionMapping;
      hdrTex.colorSpace = LinearSRGBColorSpace;
      hdrTex.flipY = true;
      hdrTex.minFilter = LinearFilter;
      hdrTex.magFilter = LinearFilter;
      hdrTex.needsUpdate = true;
      try {
        environment = generator.fromEquirectangular(hdrTex);
        scene.environment = environment.texture;
        scene.background = environment.texture;
      } finally {
        hdrTex.dispose();
        generator.dispose();
      }
    } else {
      const room = new RoomEnvironment();
      try {
        environment = generator.fromScene(room);
        scene.environment = environment.texture;
      } finally {
        room.dispose();
        generator.dispose();
      }
    }
    controls = new OrbitControls(camera, canvas);
    controls.enablePan = false;
    controls.minDistance = 2.6;
    controls.maxDistance = 6;
    controls.listenToKeyEvents(canvas);
    controls.addEventListener("change", requestFrame);
    host.append(canvas);
    observer = new IntersectionObserver((entries) => {
      visible = entries[0]?.isIntersecting ?? false;
      visibility();
    });
    observer.observe(host);
    signal.addEventListener("abort", dispose, { once: true });
    document.addEventListener("visibilitychange", visibility);
    signal.throwIfAborted();
    requestFrame();
    return {
      mesh,
      requestFrame,
      isDisposed: () => disposed,
      dispose,
      setExposure(nextEv: number) {
        if (disposed || !renderer || !isHdrEnv) return;
        renderer.toneMappingExposure = 2 ** nextEv;
        requestFrame();
      },
      setGeometry(next: MaterialGeometry) {
        if (disposed) return;
        const replacement = createPreviewGeometry(next);
        mesh.geometry = replacement;
        geometry.dispose();
        geometry = replacement;
        if (next === "plane") {
          mesh.material.side = DoubleSide;
        }
        requestFrame();
      },
    };
  } catch (error) {
    dispose();
    throw error;
  }
}

/** One view-owned geometry and studio or HDR environment. No idle loop. */
export function createMaterialPreview(
  host: HTMLElement,
  texture: TexturePixels,
  mode: MaterialMode,
  signal: AbortSignal,
  onError: () => void,
  geometry: MaterialGeometry = "sphere",
  exposure = 0,
) {
  signal.throwIfAborted();
  const isHdrEnv = texture.encoding === "hdr";
  if (isHdrEnv) {
    const { width, height, pixels } = texture;
    if (
      !Number.isSafeInteger(width) ||
      !Number.isSafeInteger(height) ||
      width < 1 ||
      height < 1 ||
      width > 4096 ||
      height > 4096 ||
      width * height > 2_000_000 ||
      !(pixels instanceof Float32Array) ||
      pixels.length !== width * height * 4
    ) {
      throw new RangeError("environment preview budget");
    }
  }
  let sample = isHdrEnv
    ? {
        map: null as DataTexture | null,
        material: new MeshStandardMaterial({
          color: 0xffffff,
          metalness: 0.9,
          roughness: 0.12,
        }),
      }
    : createMaterialSample(texture, mode);
  const mounted = mountMaterialPreviewScene(
    host,
    sample.material,
    geometry,
    signal,
    onError,
    () => {
      sample.map?.dispose();
      sample.material.dispose();
    },
    isHdrEnv ? { texture, exposure } : undefined,
  );
  return {
    dispose: mounted.dispose,
    setGeometry: mounted.setGeometry,
    setExposure: mounted.setExposure,
    setMode(next: MaterialMode) {
      if (mounted.isDisposed() || isHdrEnv) return;
      const replacement = createMaterialSample(texture, next);
      mounted.mesh.material = replacement.material;
      sample.map?.dispose();
      sample.material.dispose();
      sample = replacement;
      mounted.requestFrame();
    },
  };
}

/** Multi-map PBR material preview supporting sphere, cube, and plane geometry. */
export function createPbrMaterialPreview(
  host: HTMLElement,
  maps: PbrMaterialMaps,
  signal: AbortSignal,
  onError: () => void,
  geometry: MaterialGeometry = "sphere",
) {
  signal.throwIfAborted();
  const sample = createPbrMaterialSample(maps);
  const mounted = mountMaterialPreviewScene(
    host,
    sample.material,
    geometry,
    signal,
    onError,
    () => {
      sample.dispose();
    },
  );
  return {
    dispose: mounted.dispose,
    setGeometry: mounted.setGeometry,
  };
}
