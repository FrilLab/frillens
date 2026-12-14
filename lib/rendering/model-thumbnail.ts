import {
  AmbientLight,
  DirectionalLight,
  DoubleSide,
  MeshBasicMaterial,
  MeshStandardMaterial,
  NeutralToneMapping,
  PerspectiveCamera,
  Scene,
  Vector3,
  WebGLRenderer,
} from "three";
import type { ModelFormat } from "../../types/asset";
import { cachedModelThumbnailAdmission } from "../assets/advanced-inspection";
import { ModelPreviewError } from "../assets/model-preview-failure";
import { THUMBNAIL_HEIGHT, THUMBNAIL_WIDTH } from "../assets/thumbnail-queue";
import {
  encodeCanvasPreview,
  loadModelPreview,
} from "../runtime/native-preview";
import { SessionOperationError } from "../runtime/session";
import { assetWorker } from "../workers/client";
import { detectGpuTextureCapabilities } from "./gpu-formats";
import { hasRenderedModel } from "./model-preview-pixels";
import { loadLocalModel, modelBounds } from "./model-source";
import {
  allowsWireframeFallback,
  resizeThumbnailTextures,
} from "./thumbnail-textures";

export async function renderModelThumbnail(
  blob: Blob,
  format: ModelFormat,
  signal: AbortSignal,
): Promise<Blob> {
  const admission =
    cachedModelThumbnailAdmission(blob, format) ??
    (await assetWorker.run(
      { operation: "model.render-admission", blob, format, thumbnail: true },
      signal,
    ));
  signal.throwIfAborted();
  if (!admission.allowed) {
    throw new ModelPreviewError(`render_${admission.reason}`);
  }
  let renderer: WebGLRenderer | undefined;
  let dispose: (() => void) | undefined;
  let lost = false;
  let neutral: MeshStandardMaterial | undefined;
  let wireframe: MeshBasicMaterial | undefined;
  const retiredImages = new Set<ImageBitmap>();
  const contextLost = () => {
    lost = true;
  };
  try {
    try {
      renderer = new WebGLRenderer({
        alpha: true,
        antialias: true,
        preserveDrawingBuffer: true,
      });
      renderer.setClearColor(0x000000, 0);
      renderer.toneMapping = NeutralToneMapping;
    } catch {
      throw new ModelPreviewError("renderer_unavailable");
    }
    const gpuCapabilities = detectGpuTextureCapabilities(renderer.getContext());
    const maxTextureDimension = Math.min(
      256,
      renderer.capabilities.maxTextureSize,
    );
    const load = async (geometryOnly: boolean) => {
      const controller = new AbortController();
      const lifetime = AbortSignal.any([signal, controller.signal]);
      try {
        return await loadModelPreview(
          () =>
            loadLocalModel(blob, lifetime, admission, {
              gpuCapabilities,
              maxTextureDimension,
              geometryOnly,
            }),
          lifetime,
          20_000,
          (late) => late.dispose(),
        );
      } catch (error) {
        controller.abort();
        throw error;
      }
    };
    const loaded = await load(Boolean(admission.geometryOnly)).catch(
      (error) => {
        signal.throwIfAborted();
        if (
          admission.geometryOnly ||
          error instanceof SessionOperationError ||
          (error instanceof Error && error.message === "native_preview_busy")
        )
          throw error;
        return load(true);
      },
    );
    const model = loaded.model;
    dispose = loaded.dispose;
    signal.throwIfAborted();
    resizeThumbnailTextures(
      model.scene,
      maxTextureDimension,
      signal,
      retiredImages,
    );
    const { size, center, bounds } = modelBounds(model.scene);
    const scene = new Scene();
    const light = new DirectionalLight(0xffffff, 1.8);
    light.position.set(3, 5, 4);
    const fill = new DirectionalLight(0xffffff, 0.6);
    fill.position.set(-3, 1, -2);
    scene.add(model.scene, new AmbientLight(0xffffff, 0.65), light, fill);
    const camera = new PerspectiveCamera(
      40,
      THUMBNAIL_WIDTH / THUMBNAIL_HEIGHT,
      size / 1000,
      size * 20,
    );
    const direction = new Vector3(1, 0.65, 1).normalize();
    camera.position.copy(center).addScaledVector(direction, size);
    camera.lookAt(center);
    camera.updateMatrixWorld();
    const right = new Vector3().setFromMatrixColumn(camera.matrixWorld, 0);
    const up = new Vector3().setFromMatrixColumn(camera.matrixWorld, 1);
    const vertical = Math.tan((camera.fov * Math.PI) / 360);
    let distance = size / 2;
    for (const x of [bounds.min.x, bounds.max.x]) {
      for (const y of [bounds.min.y, bounds.max.y]) {
        for (const z of [bounds.min.z, bounds.max.z]) {
          const corner = new Vector3(x, y, z).sub(center);
          const fit = Math.max(
            Math.abs(corner.dot(up)) / vertical,
            Math.abs(corner.dot(right)) / (vertical * camera.aspect),
          );
          distance = Math.max(
            distance,
            corner.dot(direction) + fit * 1.18 + camera.near,
          );
        }
      }
    }
    camera.position.copy(center).addScaledVector(direction, distance);
    const canvas = renderer.domElement;
    canvas.addEventListener("webglcontextlost", contextLost);
    renderer.setPixelRatio(1);
    renderer.setSize(THUMBNAIL_WIDTH, THUMBNAIL_HEIGHT, false);
    const activeRenderer = renderer;
    const draw = async () => {
      activeRenderer.render(scene, camera);
      if (!hasRenderedModel(activeRenderer.getContext())) return null;
      return encodeCanvasPreview(
        () =>
          new Promise<Blob | null>((resolve) =>
            canvas.toBlob(resolve, "image/png"),
          ),
        signal,
        5000,
      );
    };
    let png = await draw().catch((error) => {
      if (
        error instanceof SessionOperationError ||
        (error instanceof Error && error.message === "native_preview_busy")
      )
        throw error;
      return null;
    });
    signal.throwIfAborted();
    if (!png && !lost && !renderer.getContext().isContextLost()) {
      neutral = new MeshStandardMaterial({
        color: 0x8b929a,
        side: DoubleSide,
        roughness: 1,
      });
      scene.overrideMaterial = neutral;
      png = await draw();
    }
    signal.throwIfAborted();
    if (
      !png &&
      !lost &&
      !renderer.getContext().isContextLost() &&
      allowsWireframeFallback(model.scene)
    ) {
      wireframe = new MeshBasicMaterial({ color: 0x1186ce, wireframe: true });
      scene.overrideMaterial = wireframe;
      png = await draw();
    }
    signal.throwIfAborted();
    if (lost || renderer.getContext().isContextLost())
      throw new ModelPreviewError("renderer_unavailable");
    if (!png)
      throw new ModelPreviewError("render_failed", "Empty model preview");
    return png;
  } finally {
    try {
      dispose?.();
      neutral?.dispose();
      wireframe?.dispose();
      for (const image of retiredImages) image.close();
    } finally {
      if (renderer) {
        renderer.domElement.removeEventListener(
          "webglcontextlost",
          contextLost,
        );
        renderer.dispose();
        renderer.forceContextLoss();
      }
    }
  }
}
