import {
  DoubleSide,
  MeshBasicMaterial,
  MeshStandardMaterial,
  NeutralToneMapping,
  PerspectiveCamera,
  Scene,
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
  applyStudioLighting,
  fitDistance,
  STUDIO_VIEW,
  updateClipPlanes,
} from "./studio";
import { leaseThumbnailRenderer } from "./thumbnail-renderer";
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
  let lease: ReturnType<typeof leaseThumbnailRenderer> | undefined;
  let rendered = false;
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
      lease = leaseThumbnailRenderer();
    } catch {
      throw new ModelPreviewError("renderer_unavailable");
    }
    const { renderer, environment } = lease;
    renderer.toneMapping = NeutralToneMapping;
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
    scene.add(model.scene);
    applyStudioLighting(scene, environment);
    const camera = new PerspectiveCamera(
      40,
      THUMBNAIL_WIDTH / THUMBNAIL_HEIGHT,
    );
    const distance = fitDistance(
      bounds,
      center,
      STUDIO_VIEW,
      camera.fov,
      camera.aspect,
    );
    camera.position.copy(center).addScaledVector(STUDIO_VIEW, distance);
    camera.lookAt(center);
    updateClipPlanes(camera, distance, size);
    const canvas = renderer.domElement;
    canvas.addEventListener("webglcontextlost", contextLost);
    const draw = async () => {
      renderer.render(scene, camera);
      if (!hasRenderedModel(renderer.getContext())) return null;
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
    rendered = true;
    return png;
  } finally {
    try {
      dispose?.();
      neutral?.dispose();
      wireframe?.dispose();
      for (const image of retiredImages) image.close();
    } finally {
      if (lease) {
        lease.renderer.domElement.removeEventListener(
          "webglcontextlost",
          contextLost,
        );
        lease.release(rendered);
      }
    }
  }
}
