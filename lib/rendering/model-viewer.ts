import {
  AmbientLight,
  type AnimationAction,
  AnimationMixer,
  DirectionalLight,
  GridHelper,
  LoopOnce,
  LoopRepeat,
  type Material,
  Mesh,
  PerspectiveCamera,
  Scene,
  Texture,
  Vector3,
  WebGLRenderer,
} from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import type { RenderAdmission } from "../assets/model";
import { THUMBNAIL_HEIGHT, THUMBNAIL_WIDTH } from "../assets/thumbnail-queue";
import {
  encodeCanvasPreview,
  loadDetailModel,
} from "../runtime/native-preview";
import { detectGpuTextureCapabilities } from "./gpu-formats";
import { loadLocalModel, modelBounds } from "./model-source";

export interface ViewerMesh {
  id: string;
  name: string;
  depth: number;
  materials: string[];
  textures: string[];
}

export async function createModelViewer(
  host: HTMLElement,
  blob: Blob,
  signal: AbortSignal,
  updateTime: (time: number, playing: boolean) => void,
  contextLost: () => void,
  admission: Extract<RenderAdmission, { allowed: true }>,
) {
  signal.throwIfAborted();
  const renderer = new WebGLRenderer({ alpha: true, antialias: true });
  const gpuCapabilities = detectGpuTextureCapabilities(renderer.getContext());
  let model: Awaited<ReturnType<typeof loadLocalModel>>["model"];
  let disposeSource: () => void = () => {};
  let framing: ReturnType<typeof modelBounds>;
  try {
    const controller = new AbortController();
    const lifetime = AbortSignal.any([signal, controller.signal]);
    const loaded = await loadDetailModel(
      () => loadLocalModel(blob, lifetime, admission, { gpuCapabilities }),
      lifetime,
      45_000,
      (late) => late.dispose(),
    ).catch((error) => {
      controller.abort();
      throw error;
    });
    model = loaded.model;
    disposeSource = loaded.dispose;
    signal.throwIfAborted();
    framing = modelBounds(model.scene);
  } catch (error) {
    disposeSource();
    renderer.dispose();
    renderer.forceContextLoss();
    throw error;
  }
  const { bounds, size, center } = framing;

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
    disposeSource();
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
      // Use the viewer camera's default layer so hiding a parent mesh does
      // not implicitly hide its independently selectable child meshes.
      if (mesh) {
        if (value) mesh.layers.enable(0);
        else mesh.layers.disable(0);
      }
      requestFrame();
    },
    async captureSnapshot(): Promise<Blob | null> {
      if (
        disposed ||
        renderer.getContext().isContextLost() ||
        canvas.width <= 0 ||
        canvas.height <= 0
      )
        return null;
      renderer.render(scene, camera);
      const target = document.createElement("canvas");
      target.width = THUMBNAIL_WIDTH;
      target.height = THUMBNAIL_HEIGHT;
      const ctx = target.getContext("2d");
      if (!ctx) return null;
      // Preserve rendered aspect ratio (contain-fit centered in 192x112).
      const scale = Math.min(
        THUMBNAIL_WIDTH / canvas.width,
        THUMBNAIL_HEIGHT / canvas.height,
      );
      const drawW = Math.max(1, Math.round(canvas.width * scale));
      const drawH = Math.max(1, Math.round(canvas.height * scale));
      const dx = Math.floor((THUMBNAIL_WIDTH - drawW) / 2);
      const dy = Math.floor((THUMBNAIL_HEIGHT - drawH) / 2);
      ctx.drawImage(canvas, dx, dy, drawW, drawH);
      return await encodeCanvasPreview(
        () =>
          new Promise<Blob | null>((resolve) =>
            target.toBlob(resolve, "image/png"),
          ),
        signal,
        5000,
      );
    },
  };
}
