import { NoToneMapping, WebGLRenderer, type WebGLRenderTarget } from "three";
import { THUMBNAIL_HEIGHT, THUMBNAIL_WIDTH } from "../assets/thumbnail-queue";
import { createStudioEnvironment } from "./studio";

/** Long enough to bridge neighbouring cards, short enough to free the GPU. */
export const IDLE_RELEASE_MS = 2_000;

interface PooledRenderer {
  renderer: WebGLRenderer;
  environment: WebGLRenderTarget;
}

let idle: PooledRenderer | undefined;
let timer: ReturnType<typeof setTimeout> | undefined;

function destroy({ renderer, environment }: PooledRenderer) {
  try {
    environment.dispose();
  } finally {
    renderer.dispose();
    renderer.forceContextLoss();
  }
}

/** Interactive views call this first, so a view never holds two contexts. */
export function releaseThumbnailRenderer() {
  clearTimeout(timer);
  timer = undefined;
  document.removeEventListener("visibilitychange", releaseThumbnailRenderer);
  const pooled = idle;
  idle = undefined;
  if (pooled) destroy(pooled);
}

function create(): PooledRenderer {
  const renderer = new WebGLRenderer({
    alpha: true,
    antialias: true,
    preserveDrawingBuffer: true,
  });
  try {
    renderer.setClearColor(0x000000, 0);
    renderer.setPixelRatio(1);
    renderer.setSize(THUMBNAIL_WIDTH, THUMBNAIL_HEIGHT, false);
    return { renderer, environment: createStudioEnvironment(renderer) };
  } catch (error) {
    renderer.dispose();
    renderer.forceContextLoss();
    throw error;
  }
}

/**
 * Lease the one static-snapshot renderer. Creating a WebGL context and its
 * lighting costs more than drawing a card, so consecutive cards share them.
 * Callers own and dispose every model resource; only the empty renderer and
 * the generated environment stay, and only until the lane goes idle.
 * A concurrent lease gets its own renderer instead of a shared canvas.
 */
export function leaseThumbnailRenderer() {
  let pooled = idle;
  idle = undefined;
  clearTimeout(timer);
  timer = undefined;
  document.removeEventListener("visibilitychange", releaseThumbnailRenderer);
  if (pooled?.renderer.getContext().isContextLost()) {
    destroy(pooled);
    pooled = undefined;
  }
  const active = pooled ?? create();
  let released = false;
  return {
    renderer: active.renderer,
    environment: active.environment.texture,
    /** Pass false after a failure so later cards start from a clean context. */
    release(reusable: boolean) {
      if (released) return;
      released = true;
      active.renderer.toneMapping = NoToneMapping;
      active.renderer.renderLists.dispose();
      if (
        !reusable ||
        idle ||
        document.hidden ||
        active.renderer.getContext().isContextLost()
      ) {
        destroy(active);
        return;
      }
      idle = active;
      timer = setTimeout(releaseThumbnailRenderer, IDLE_RELEASE_MS);
      document.addEventListener("visibilitychange", releaseThumbnailRenderer);
    },
  };
}
