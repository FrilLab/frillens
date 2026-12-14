// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AdvancedPreview } from "../lib/assets/advanced-inspection";
import { assetMetadata } from "../lib/assets/metadata";
import type { Asset } from "../types/asset";

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const mockWorkerRun = vi.fn();
const mockCreateModelViewer = vi.fn();

vi.mock("../lib/workers/client", () => ({
  assetWorker: {
    run: (...args: unknown[]) => mockWorkerRun(...args),
  },
}));

vi.mock("../lib/rendering/model-viewer", () => ({
  createModelViewer: (...args: unknown[]) => mockCreateModelViewer(...args),
}));

import { AdvancedAssetPreview } from "../components/assets/advanced-asset-preview";
import { AssetDetailHeader } from "../components/assets/asset-detail-header";
import ModelViewer from "../components/assets/model-viewer";

const MESSAGES: Record<string, string> = {
  closeAssetDetail: "Close details",
  trustStructuralOnly: "Structural",
  trustStructuralOnlyReason: "Container and structure verified.",
  modelViewerTitle: "3D view",
  modelViewerOpen: "Open 3D View",
  modelViewerClose: "Close 3D View",
  modelViewerFit: "Fit view",
  modelViewerWireframe: "Wireframe",
  modelViewerGrid: "Grid",
  modelViewerPlay: "Play",
  modelViewerPause: "Pause",
  modelViewerRestart: "Restart",
  modelViewerLoop: "Loop",
  modelViewerTimeline: "Animation timeline",
  modelAnimations: "Animations",
  modelViewerScene: "Scene meshes",
  modelViewerMeshCount: "$1/$2 visible",
  modelViewerHiddenCount: "$1 hidden",
  modelViewerShowAll: "Show all",
  modelViewerHideAll: "Hide all",
  modelViewerSelectMesh: "Select mesh $1: $2",
  modelViewerMeshVisibility: "Mesh $1 visibility: $2",
  modelViewerShowMesh: "Show mesh",
  modelViewerHideMesh: "Hide mesh",
  modelMaterials: "Materials",
  modelTextures: "Textures",
  previewLoading: "Loading preview…",
  modelValidationLabel: "Validation",
  modelValidation_structural: "Structural",
};

function stubMessages() {
  vi.stubGlobal("chrome", {
    i18n: {
      getMessage: (key: string, subs?: string | string[]) => {
        let message = MESSAGES[key] ?? key;
        const list = Array.isArray(subs) ? subs : subs ? [subs] : [];
        list.forEach((value, index) => {
          message = message.replace(`$${index + 1}`, value);
        });
        return message;
      },
    },
  });
}

function makeViewerMock() {
  let onTick: ((time: number, playing: boolean) => void) | undefined;
  let playing = false;
  let time = 0;
  const instance = {
    fit: vi.fn(),
    wireframe: vi.fn(),
    grid: vi.fn(),
    meshVisible: vi.fn(),
    selectClip: vi.fn((index: number) => {
      time = 0;
      onTick?.(time, playing);
      return index;
    }),
    setPlaying: vi.fn((next: boolean) => {
      playing = next;
      onTick?.(time, playing);
    }),
    setLoop: vi.fn(),
    scrub: vi.fn((next: number) => {
      time = next;
      onTick?.(time, playing);
    }),
    captureSnapshot: vi.fn(async () => null),
    meshes: [
      {
        id: "mesh-0",
        name: "Body",
        depth: 0,
        materials: ["StandardMat"],
        textures: [],
      },
    ],
    clips: [
      { id: "clip-0", name: "Walk", duration: 2.4 },
      { id: "clip-1", name: "Run", duration: 1.2 },
    ],
  };
  mockWorkerRun.mockResolvedValue({ allowed: true });
  mockCreateModelViewer.mockImplementation(
    async (
      _el: HTMLElement,
      _blob: Blob,
      _signal: AbortSignal,
      tick: (t: number, active: boolean) => void,
    ) => {
      onTick = tick;
      return instance;
    },
  );
  return instance;
}

describe("3D detail view header and viewer controls", () => {
  let container: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;

  beforeEach(() => {
    stubMessages();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    mockWorkerRun.mockReset();
    mockCreateModelViewer.mockReset();
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    vi.unstubAllGlobals();
  });

  it("renders structured header hierarchy with filename, Structural badge, and model metadata", async () => {
    const asset: Asset = {
      id: 1,
      category: "model",
      format: "glb",
      name: "DamagedHelmet.glb",
      size: 3_774_874,
      status: "ready",
      formatConfidence: "confirmed",
      sources: ["network"],
      advancedMetadata: {
        kind: "model",
        coverage: "structural",
        meshes: 1,
        triangles: 15_452,
      },
    };
    const onClose = vi.fn();

    await act(async () => {
      root.render(
        <AssetDetailHeader
          asset={asset}
          metadata={assetMetadata(asset)}
          onClose={onClose}
        />,
      );
    });

    expect(container.textContent).toContain("DamagedHelmet.glb");
    expect(container.textContent).toContain("Structural");
    expect(container.textContent).toContain("GLB · 15,452 tris · 3.6 MiB");
    const close = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Close details"]',
    );
    expect(close).not.toBeNull();
    await act(async () => {
      close?.click();
    });
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("renders canvas overlay view toolbar, compact animation controls, and preserves all interactions", async () => {
    const viewer = makeViewerMock();
    const onClose = vi.fn();

    await act(async () => {
      root.render(
        <ModelViewer
          blob={new Blob(["glb"], { type: "model/gltf-binary" })}
          format="glb"
          onClose={onClose}
        />,
      );
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    // Canvas overlay toolbar contains Fit view, Wireframe, Grid.
    const toolbar = container.querySelector('[role="toolbar"]');
    expect(toolbar).not.toBeNull();
    const fit = toolbar?.querySelector<HTMLButtonElement>(
      'button[aria-label="Fit view"]',
    );
    const wireframe = toolbar?.querySelector<HTMLButtonElement>(
      'button[aria-label="Wireframe"]',
    );
    const grid = toolbar?.querySelector<HTMLButtonElement>(
      'button[aria-label="Grid"]',
    );
    expect(fit).not.toBeNull();
    expect(wireframe?.getAttribute("aria-pressed")).toBe("false");
    expect(grid?.getAttribute("aria-pressed")).toBe("false");

    await act(async () => {
      fit?.click();
      wireframe?.click();
      grid?.click();
    });
    expect(viewer.fit).toHaveBeenCalledOnce();
    expect(viewer.wireframe).toHaveBeenCalledWith(true);
    expect(viewer.grid).toHaveBeenCalledWith(true);
    expect(wireframe?.getAttribute("aria-pressed")).toBe("true");
    expect(grid?.getAttribute("aria-pressed")).toBe("true");

    // Compact close 3D View action inside canvas overlay.
    const close3d = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Close 3D View"]',
    );
    expect(close3d?.getAttribute("aria-expanded")).toBe("true");
    await act(async () => {
      close3d?.click();
    });
    expect(onClose).toHaveBeenCalledOnce();

    // Animation controls: Play/Pause icon toggle, Restart, Loop toggle, clip selector, full-width timeline.
    const play = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Play"]',
    );
    expect(play?.getAttribute("aria-pressed")).toBe("false");
    await act(async () => {
      play?.click();
    });
    expect(viewer.setPlaying).toHaveBeenCalledWith(true);
    const pause = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Pause"]',
    );
    expect(pause?.getAttribute("aria-pressed")).toBe("true");

    const restart = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Restart"]',
    );
    await act(async () => {
      restart?.click();
    });
    expect(viewer.scrub).toHaveBeenCalledWith(0);

    const loop = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Loop"]',
    );
    expect(loop?.getAttribute("aria-pressed")).toBe("true");
    await act(async () => {
      loop?.click();
    });
    expect(viewer.setLoop).toHaveBeenCalledWith(false);
    expect(loop?.getAttribute("aria-pressed")).toBe("false");

    const clipSelect = container.querySelector<HTMLSelectElement>(
      'select[aria-label="Animations"]',
    );
    expect(clipSelect?.value).toBe("0");
    await act(async () => {
      if (clipSelect) {
        clipSelect.value = "1";
        clipSelect.dispatchEvent(new Event("change", { bubbles: true }));
      }
    });
    expect(viewer.selectClip).toHaveBeenCalledWith(1);

    const timeline = container.querySelector<HTMLInputElement>(
      'input[type="range"][aria-label="Animation timeline"]',
    );
    expect(timeline).not.toBeNull();
    const nativeSetter = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value",
    )?.set;
    await act(async () => {
      if (timeline && nativeSetter) {
        nativeSetter.call(timeline, "0.75");
        timeline.dispatchEvent(new Event("input", { bubbles: true }));
        timeline.dispatchEvent(new Event("change", { bubbles: true }));
      }
    });
    expect(viewer.scrub).toHaveBeenCalledWith(0.75);
    expect(container.textContent).toContain("0.75");
    expect(container.textContent).toContain("1.20s");
  });

  it("opens and closes 3D view cleanly via AdvancedAssetPreview", async () => {
    makeViewerMock();
    const preview: AdvancedPreview = {
      kind: "model",
      format: "glb",
      blob: new Blob(["glb"], { type: "model/gltf-binary" }),
      details: {
        version: "2.0",
        generator: null,
        scenes: 1,
        nodes: 2,
        meshes: 1,
        materials: 1,
        textures: 0,
        images: 0,
        animations: 2,
        skins: 0,
        joints: 0,
        bufferCount: 1,
        bufferViews: 2,
        accessors: 2,
        accessorTypes: ["VEC3"],
        buffers: [],
        declaredBufferBytes: 1024,
        extensionsUsed: [],
        extensionsRequired: [],
        notes: [],
        references: [],
        checksPerformed: [],
        dependencies: [],
        embeddedTextures: [],
        packageReady: true,
        validationCoverage: "structural",
        geometry: {
          primitives: 1,
          vertices: 100,
          triangles: 50,
          modes: [4],
          indexTypes: ["UNSIGNED_SHORT"],
          bounds: null,
          sparse: false,
        },
      },
    };

    await act(async () => {
      root.render(
        <AdvancedAssetPreview
          value={preview}
          name="fixture.glb"
          loadingModel={false}
        />,
      );
    });

    const open = container.querySelector<HTMLButtonElement>("button");
    expect(open?.textContent).toContain("Open 3D View");
    expect(open?.getAttribute("aria-expanded")).toBe("false");

    await act(async () => {
      open?.click();
      await Promise.resolve();
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });

    const close3d = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Close 3D View"]',
    );
    expect(close3d).not.toBeNull();
    expect(close3d?.getAttribute("aria-expanded")).toBe("true");
    // The Open 3D View full-width text banner is hidden while the viewer is open.
    expect(container.textContent).not.toContain("Open 3D View");

    await act(async () => {
      close3d?.click();
    });
    expect(container.textContent).toContain("Open 3D View");
  });
});
