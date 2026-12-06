import {
  ACESFilmicToneMapping,
  DataTexture,
  DirectionalLight,
  EquirectangularReflectionMapping,
  FloatType,
  LinearFilter,
  LinearSRGBColorSpace,
  Mesh,
  MeshStandardMaterial,
  NoColorSpace,
  PerspectiveCamera,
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
import type { TexturePixels } from "./texture-view";

export const MATERIAL_MODES = [
  "baseColor",
  "normal",
  "metallicRoughness",
  "occlusion",
  "orm",
  "emissive",
] as const;
export type MaterialMode = (typeof MATERIAL_MODES)[number];

export function defaultMaterialMode(
  usages: Asset["textureUsage"],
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
  switch (textureRole) {
    case "normal":
      return "normal";
    case "roughness":
    case "metalness":
      return "metallicRoughness";
    case "ambient_occlusion":
      return "occlusion";
    case "packed":
      return "orm";
    case "emissive":
      return "emissive";
    default:
      return "baseColor";
  }
}

/** Reuse the Inspector's bounded decoded bytes, not its projected snapshot. */
export function createMaterialSample(
  texture: TexturePixels,
  mode: MaterialMode,
) {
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
  )
    throw new RangeError("material preview budget");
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
  map.colorSpace =
    mode === "baseColor" || mode === "emissive"
      ? encoding === "srgb"
        ? SRGBColorSpace
        : LinearSRGBColorSpace
      : NoColorSpace;
  map.needsUpdate = true;
  const material = new MeshStandardMaterial({
    color: mode === "baseColor" ? 0xffffff : 0xb0b0b0,
    roughness: 0.55,
    metalness: 0,
  });
  if (mode === "baseColor") material.map = map;
  if (mode === "normal") material.normalMap = map;
  if (mode === "metallicRoughness" || mode === "orm") {
    material.roughness = 1;
    material.metalness = 1;
    material.roughnessMap = map;
    material.metalnessMap = map;
  }
  if (mode === "occlusion" || mode === "orm") material.aoMap = map;
  if (mode === "emissive") {
    material.emissive.setHex(0xffffff);
    material.emissiveMap = map;
    material.color.setHex(0x252525);
  }
  return { map, material };
}

/** One view-owned sphere and studio or HDR environment. No idle loop. */
export function createMaterialPreview(
  host: HTMLElement,
  texture: TexturePixels,
  mode: MaterialMode,
  signal: AbortSignal,
  onError: () => void,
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
  const geometry = new SphereGeometry(1, 48, 32);
  const scene = new Scene();
  const camera = new PerspectiveCamera(40, 1, 0.1, 20);
  camera.position.set(0, 0, 3.6);
  const light = new DirectionalLight(0xffffff, isHdrEnv ? 0.25 : 2);
  light.position.set(3, 4, 4);
  const mesh = new Mesh(geometry, sample.material);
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
    sample.map?.dispose();
    sample.material.dispose();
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
    if (isHdrEnv) {
      renderer.toneMapping = ACESFilmicToneMapping;
      renderer.toneMappingExposure = 2 ** exposure;
    }
    const canvas = renderer.domElement;
    canvas.className = "block h-full w-full touch-none";
    canvas.tabIndex = 0;
    canvas.setAttribute("aria-label", host.getAttribute("aria-label") ?? "");
    canvas.addEventListener("webglcontextlost", lost);
    const generator = new PMREMGenerator(renderer);
    if (isHdrEnv) {
      const hdrTex = new DataTexture(
        texture.pixels as Float32Array,
        texture.width,
        texture.height,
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
      dispose,
      setExposure(nextEv: number) {
        if (disposed || !renderer || !isHdrEnv) return;
        renderer.toneMappingExposure = 2 ** nextEv;
        requestFrame();
      },
      setMode(next: MaterialMode) {
        if (disposed || isHdrEnv) return;
        const replacement = createMaterialSample(texture, next);
        mesh.material = replacement.material;
        sample.map?.dispose();
        sample.material.dispose();
        sample = replacement;
        requestFrame();
      },
    };
  } catch (error) {
    dispose();
    throw error;
  }
}
