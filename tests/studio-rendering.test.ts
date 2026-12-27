// @vitest-environment jsdom
import { Box3, PerspectiveCamera, Vector3 } from "three";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { FakeRenderer, created, environments } = vi.hoisted(() => {
  const created: FakeRenderer[] = [];
  const environments: { dispose: ReturnType<typeof vi.fn> }[] = [];
  class FakeRenderer {
    lost = false;
    dispose = vi.fn();
    forceContextLoss = vi.fn();
    setClearColor = vi.fn();
    setPixelRatio = vi.fn();
    setSize = vi.fn();
    renderLists = { dispose: vi.fn() };
    toneMapping = 0;
    constructor() {
      created.push(this);
    }
    getContext() {
      return { isContextLost: () => this.lost };
    }
  }
  return { FakeRenderer, created, environments };
});

vi.mock("three", async (original) => ({
  ...(await original<typeof import("three")>()),
  WebGLRenderer: FakeRenderer,
}));
vi.mock("../lib/rendering/studio", async (original) => ({
  ...(await original<typeof import("../lib/rendering/studio")>()),
  createStudioEnvironment: () => {
    const environment = { texture: {}, dispose: vi.fn() };
    environments.push(environment);
    return environment;
  },
}));

import {
  fitDistance,
  STUDIO_VIEW,
  updateClipPlanes,
} from "../lib/rendering/studio";
import {
  IDLE_RELEASE_MS,
  leaseThumbnailRenderer,
  releaseThumbnailRenderer,
} from "../lib/rendering/thumbnail-renderer";

describe("studio framing", () => {
  it.each([
    ["flat", [40, 0.1, 40], 192 / 112],
    ["tall", [1, 60, 1], 192 / 112],
    ["narrow panel", [30, 4, 2], 0.6],
  ] as const)(
    "keeps every corner of a %s model in view",
    (_name, extent, aspect) => {
      const bounds = new Box3(new Vector3(), new Vector3(...extent));
      const center = bounds.getCenter(new Vector3());
      const size = bounds.getSize(new Vector3()).length();
      const camera = new PerspectiveCamera(45, aspect);
      const distance = fitDistance(bounds, center, STUDIO_VIEW, 45, aspect);
      camera.position.copy(center).addScaledVector(STUDIO_VIEW, distance);
      camera.lookAt(center);
      updateClipPlanes(camera, distance, size);
      camera.updateMatrixWorld();
      let reach = 0;
      for (const x of [0, extent[0]])
        for (const y of [0, extent[1]])
          for (const z of [0, extent[2]]) {
            const corner = new Vector3(x, y, z).project(camera);
            reach = Math.max(reach, Math.abs(corner.x), Math.abs(corner.y));
            expect(Math.abs(corner.z)).toBeLessThan(1);
          }
      expect(reach).toBeLessThan(1);
      expect(reach).toBeGreaterThan(0.6);
    },
  );

  it("keeps a usable depth range at every zoom level", () => {
    const camera = new PerspectiveCamera();
    for (const distance of [0.01, 0.5, 1.2, 10, 50]) {
      updateClipPlanes(camera, distance, 1);
      expect(camera.near).toBeGreaterThan(0);
      expect(camera.near).toBeLessThan(distance);
      expect(camera.far).toBeGreaterThan(distance);
      if (distance >= 0.5)
        expect(camera.far / camera.near).toBeLessThanOrEqual(2500);
    }
  });
});

describe("thumbnail renderer lease", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    created.length = 0;
    environments.length = 0;
  });
  afterEach(() => {
    vi.runAllTimers();
    vi.useRealTimers();
  });

  it("shares one context across consecutive cards and frees it when idle", () => {
    leaseThumbnailRenderer().release(true);
    vi.advanceTimersByTime(IDLE_RELEASE_MS - 1);
    const second = leaseThumbnailRenderer();
    vi.advanceTimersByTime(IDLE_RELEASE_MS * 2);
    expect(created).toHaveLength(1);
    expect(created[0]?.dispose).not.toHaveBeenCalled();
    second.release(true);
    second.release(true);
    vi.advanceTimersByTime(IDLE_RELEASE_MS);
    expect(environments[0]?.dispose).toHaveBeenCalledOnce();
    expect(created[0]?.dispose).toHaveBeenCalledOnce();
    expect(created[0]?.forceContextLoss).toHaveBeenCalledOnce();
  });

  it("frees the idle context at once for an interactive view, not an active one", () => {
    const lease = leaseThumbnailRenderer();
    releaseThumbnailRenderer();
    expect(created[0]?.dispose).not.toHaveBeenCalled();
    lease.release(true);
    releaseThumbnailRenderer();
    expect(created[0]?.dispose).toHaveBeenCalledOnce();
  });

  it("never shares a canvas between concurrent leases", () => {
    const first = leaseThumbnailRenderer();
    const second = leaseThumbnailRenderer();
    expect(second.renderer).not.toBe(first.renderer);
    first.release(true);
    second.release(true);
    expect(created[0]?.dispose).not.toHaveBeenCalled();
    expect(created[1]?.dispose).toHaveBeenCalledOnce();
  });

  it("discards a renderer after a failure, a lost context or a hidden view", () => {
    leaseThumbnailRenderer().release(false);
    expect(created[0]?.dispose).toHaveBeenCalledOnce();

    leaseThumbnailRenderer().release(true);
    if (created[1]) created[1].lost = true;
    leaseThumbnailRenderer().release(true);
    expect(created).toHaveLength(3);
    expect(created[1]?.dispose).toHaveBeenCalledOnce();

    document.dispatchEvent(new Event("visibilitychange"));
    expect(created[2]?.dispose).toHaveBeenCalledOnce();
  });
});
