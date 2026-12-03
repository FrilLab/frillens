import {
  AmbientLight,
  type AnimationAction,
  AnimationMixer,
  Box3,
  type BufferGeometry,
  DirectionalLight,
  GridHelper,
  LoadingManager,
  LoopOnce,
  LoopRepeat,
  type Material,
  Mesh,
  type Object3D,
  PerspectiveCamera,
  Scene,
  SkinnedMesh,
  Texture,
  Vector3,
  WebGLRenderer,
} from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { type GLTF, GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import type { ModelFormat } from "../../types/asset";
import { base64Bytes } from "../assets/base64";

export interface ViewerMesh {
  id: string;
  name: string;
  depth: number;
  materials: string[];
  textures: string[];
}

function disposeModel(scenes: Object3D[]) {
  const geometries = new Set<BufferGeometry>();
  const materials = new Set<Material>();
  const textures = new Set<Texture>();
  const skeletons = new Set<SkinnedMesh["skeleton"]>();
  const images = new Set<ImageBitmap>();
  for (const scene of scenes)
    scene.traverse((node) => {
      if (!(node instanceof Mesh)) return;
      geometries.add(node.geometry);
      for (const material of Array.isArray(node.material)
        ? node.material
        : [node.material]) {
        materials.add(material);
        for (const value of Object.values(material))
          if (value instanceof Texture) textures.add(value);
      }
      if (node instanceof SkinnedMesh) skeletons.add(node.skeleton);
    });
  for (const geometry of geometries) geometry.dispose();
  for (const material of materials) material.dispose();
  for (const texture of textures) {
    if (texture.image instanceof ImageBitmap) images.add(texture.image);
    texture.dispose();
  }
  for (const image of images) image.close();
  for (const skeleton of skeletons) skeleton.dispose();
}

function assetLoader(urls: Set<string>, signal: AbortSignal) {
  const manager = new LoadingManager();
  manager.setURLModifier((url) => {
    if (url.startsWith(`blob:${location.origin}/`)) {
      // Model admission disallows authored Blob URLs. These URLs are generated
      // by GLTFLoader from the validated embedded image bufferViews.
      if (signal.aborted) {
        URL.revokeObjectURL(url);
        signal.throwIfAborted();
      }
      urls.add(url);
      return url;
    }
    signal.throwIfAborted();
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

export async function createModelViewer(
  host: HTMLElement,
  blob: Blob,
  format: ModelFormat,
  signal: AbortSignal,
  updateTime: (time: number, playing: boolean) => void,
  contextLost: () => void,
  meshopt = false,
) {
  const urls = new Set<string>();
  let model: GLTF;
  try {
    const loader = assetLoader(urls, signal);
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
    model = await loader.parseAsync(localizeModel(bytes, format, urls), "");
  } finally {
    for (const url of urls) URL.revokeObjectURL(url);
  }
  if (signal.aborted) {
    disposeModel(model.scenes);
    signal.throwIfAborted();
  }
  const bounds = new Box3().setFromObject(model.scene);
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
    disposeModel(model.scenes);
    throw new Error("invalid model bounds");
  }
  let renderer: WebGLRenderer;
  try {
    renderer = new WebGLRenderer({ alpha: true, antialias: true });
  } catch (error) {
    disposeModel(model.scenes);
    throw error;
  }

  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.5));
  const canvas = renderer.domElement;
  canvas.className = "block h-full w-full touch-none";
  canvas.tabIndex = 0;
  host.append(canvas);
  const scene = new Scene();
  scene.add(model.scene, new AmbientLight(0xffffff, 1.6));
  const key = new DirectionalLight(0xffffff, 2.0);
  key.position.set(3, 5, 4);
  scene.add(key);
  const grid = new GridHelper(size * 2, 10, 0x838892, 0x737781);
  grid.position.set(center.x, bounds.min.y, center.z);
  grid.visible = false;
  scene.add(grid);
  const camera = new PerspectiveCamera(45, 1, size / 10000, size * 100);
  const controls = new OrbitControls(camera, canvas);
  controls.listenToKeyEvents(canvas);
  controls.maxDistance = size * 50;
  controls.minDistance = size / 100;
  const meshes: Mesh[] = [];
  const meshInfo: ViewerMesh[] = [];
  model.scene.traverse((node) => {
    if (!(node instanceof Mesh)) return;
    meshes.push(node);
    const materials = Array.isArray(node.material)
      ? node.material
      : [node.material];
    let depth = 0;
    for (
      let parent = node.parent;
      parent && parent !== model.scene;
      parent = parent.parent
    )
      depth++;
    meshInfo.push({
      id: node.uuid,
      name: node.name.slice(0, 80) || String(meshes.length),
      depth,
      materials: materials.map(
        (material) => material.name.slice(0, 80) || material.type,
      ),
      textures: [
        ...new Set(
          materials.flatMap((material) =>
            Object.entries(material)
              .filter(
                (entry): entry is [string, Texture] =>
                  entry[1] instanceof Texture,
              )
              .map(([slot, value]) => value.name?.slice(0, 80) || slot),
          ),
        ),
      ],
    });
  });
  const wireframeMaterials = new Map<
    Material & { wireframe: boolean },
    boolean
  >();
  for (const mesh of meshes) {
    for (const material of Array.isArray(mesh.material)
      ? mesh.material
      : [mesh.material]) {
      if (
        "wireframe" in material &&
        typeof material.wireframe === "boolean" &&
        !wireframeMaterials.has(material as Material & { wireframe: boolean })
      )
        wireframeMaterials.set(
          material as Material & { wireframe: boolean },
          material.wireframe,
        );
    }
  }
  const mixer = new AnimationMixer(model.scene);
  let action: AnimationAction | undefined;
  let playing = false;
  let loop = true;
  let disposed = false;
  let visible = true;
  let frame = 0;
  let lastFrame = 0;
  let lastUpdate = 0;

  function requestFrame() {
    if (!frame && !disposed && visible && !document.hidden)
      frame = requestAnimationFrame(draw);
  }
  function draw(time: number) {
    frame = 0;
    if (disposed || document.hidden || !visible) return;
    if (playing) {
      mixer.update(lastFrame ? Math.min((time - lastFrame) / 1000, 0.1) : 0);
      lastFrame = time;
    }
    renderer.render(scene, camera);
    if (playing && time - lastUpdate >= 100) {
      lastUpdate = time;
      updateTime(action?.time ?? 0, playing);
    }
    if (playing) requestFrame();
  }
  function visibility() {
    lastFrame = 0;
    if (!visible || document.hidden) {
      cancelAnimationFrame(frame);
      frame = 0;
    } else requestFrame();
  }
  function resize() {
    const { width, height } = host.getBoundingClientRect();
    if (width <= 0 || height <= 0) return;
    const scale = Math.min(1, 1200 / width, 900 / height);
    renderer.setSize(
      Math.ceil(width * scale),
      Math.ceil(height * scale),
      false,
    );
    camera.aspect = width / height;
    camera.updateProjectionMatrix();
    requestFrame();
  }
  function fitCamera() {
    controls.target.copy(center);
    const distance = (size / Math.max(0.1, Math.min(1, camera.aspect))) * 1.25;
    camera.position
      .copy(center)
      .add(new Vector3(1, 0.65, 1).normalize().multiplyScalar(distance));
    controls.update();
    requestFrame();
  }
  function setPlaying(value: boolean) {
    playing = Boolean(action && value);
    lastFrame = 0;
    if (action) action.paused = !playing;
    updateTime(action?.time ?? 0, playing);
    requestFrame();
  }
  function setLoop(value: boolean) {
    loop = value;
    action?.setLoop(loop ? LoopRepeat : LoopOnce, loop ? Infinity : 1);
  }
  function scrub(time: number) {
    if (!action) return;
    action.enabled = true;
    action.time = Math.max(0, Math.min(action.getClip().duration, time));
    mixer.update(0);
    updateTime(action.time, playing);
    requestFrame();
  }
  function selectClip(index: number) {
    mixer.stopAllAction();
    const clip = model.animations[index];
    action = clip ? mixer.clipAction(clip).reset().play() : undefined;
    if (action) action.clampWhenFinished = true;
    setLoop(loop);
    setPlaying(false);
    mixer.update(0);
  }
  const finished = () => setPlaying(false);
  const lost = (event: Event) => {
    event.preventDefault();
    dispose();
    contextLost();
  };
  const observer = new ResizeObserver(resize);
  const intersection = new IntersectionObserver((entries) => {
    visible = entries[0]?.isIntersecting ?? false;
    visibility();
  });
  function dispose() {
    if (disposed) return;
    disposed = true;
    signal.removeEventListener("abort", dispose);
    document.removeEventListener("visibilitychange", visibility);
    canvas.removeEventListener("webglcontextlost", lost);
    observer.disconnect();
    intersection.disconnect();
    cancelAnimationFrame(frame);
    controls.removeEventListener("change", requestFrame);
    controls.dispose();
    mixer.removeEventListener("finished", finished);
    mixer.stopAllAction();
    mixer.uncacheRoot(model.scene);
    disposeModel(model.scenes);
    grid.geometry.dispose();
    grid.material.dispose();
    renderer.dispose();
    renderer.forceContextLoss();
    canvas.remove();
  }
  signal.addEventListener("abort", dispose, { once: true });
  document.addEventListener("visibilitychange", visibility);
  canvas.addEventListener("webglcontextlost", lost);
  controls.addEventListener("change", requestFrame);
  mixer.addEventListener("finished", finished);
  observer.observe(host);
  intersection.observe(host);
  resize();
  fitCamera();
  selectClip(0);

  return {
    meshes: meshInfo,
    clips: model.animations.map((clip, index) => ({
      id: clip.uuid,
      name: clip.name.slice(0, 80) || String(index + 1),
      duration: clip.duration,
    })),
    fit: fitCamera,
    setPlaying,
    selectClip,
    setLoop,
    scrub,
    dispose,
    wireframe(value: boolean) {
      for (const [material, original] of wireframeMaterials)
        material.wireframe = value || original;
      requestFrame();
    },
    grid(value: boolean) {
      grid.visible = value;
      requestFrame();
    },
    meshVisible(index: number, value: boolean) {
      const mesh = meshes[index];
      if (mesh) mesh.visible = value;
      requestFrame();
    },
  };
}
