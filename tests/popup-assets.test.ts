import { JSDOM } from "jsdom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as advancedInspection from "../lib/assets/advanced-inspection";
import { assetTrust } from "../lib/assets/asset-trust";
import {
  type DependencyResolutionRequest,
  inspectModel,
} from "../lib/assets/model";
import {
  createPopupSession,
  isInspectableTabUrl,
  type PopupInspectionState,
} from "../lib/assets/popup";
import { detectionKey } from "../lib/assets/quick-detection";
import { MAX_ASSET_BYTES, MAX_MODEL_BYTES } from "../lib/assets/resource";

import { assetWorker } from "../lib/workers/client";
import { createFixtureAssets } from "../scripts/fixtures/assets.mjs";

const PNG_1X1 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
const PNG_16X16 =
  "iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAAGUlEQVR4nGMUbDvHQApgIkn1qIZRDUNKAwB2FQGFDvV1tAAAAABJRU5ErkJggg==";
const SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"><rect width="8" height="8" fill="#1186ce"/></svg>';

describe("Quick Mode popup session", () => {
  const tabUpdatedListeners = new Set<(id: number, info: unknown) => void>();
  const tabRemovedListeners = new Set<(id: number) => void>();
  let executeMock: ReturnType<typeof vi.fn>;
  let activeUrl = "https://example.test/page?token=123";

  beforeEach(() => {
    activeUrl = "https://example.test/page?token=123";
    executeMock = vi.fn();
    const dom = new JSDOM("<!doctype html><html><body></body></html>");
    vi.stubGlobal("window", dom.window);
    vi.stubGlobal("navigator", {
      locks: {
        request: async (
          _name: string,
          { signal }: { signal: AbortSignal },
          work: () => Promise<void>,
        ) => {
          signal.throwIfAborted();
          await work();
        },
      },
    });
    vi.stubGlobal("document", dom.window.document);
    vi.stubGlobal("DOMParser", dom.window.DOMParser);
    vi.stubGlobal("XMLSerializer", dom.window.XMLSerializer);
    vi.stubGlobal("chrome", {
      tabs: {
        query: vi.fn(async () => [{ id: 42, url: activeUrl }]),
        onUpdated: {
          addListener: (fn: (id: number, info: unknown) => void) =>
            tabUpdatedListeners.add(fn),
          removeListener: (fn: (id: number, info: unknown) => void) =>
            tabUpdatedListeners.delete(fn),
        },
        onRemoved: {
          addListener: (fn: (id: number) => void) =>
            tabRemovedListeners.add(fn),
          removeListener: (fn: (id: number) => void) =>
            tabRemovedListeners.delete(fn),
        },
      },
      scripting: {
        executeScript: executeMock,
      },
    });
  });

  afterEach(() => {
    tabUpdatedListeners.clear();
    tabRemovedListeners.clear();
    vi.unstubAllGlobals();
  });

  it("reports inaccessible frames and resets the notice on a fresh scan", async () => {
    executeMock.mockResolvedValueOnce([
      {
        result: {
          coverage: {
            scannedElements: 8,
            skippedCrossOriginFrames: 2,
          },
        },
      },
    ]);
    let current: PopupInspectionState | undefined;
    const session = createPopupSession((next) => {
      current = next;
    });
    try {
      await session.inspect();
      expect(current?.skippedCrossOriginFrames).toBe(2);
      executeMock.mockResolvedValueOnce([{ result: { urls: [] } }]);
      await session.inspect();
      expect(current?.skippedCrossOriginFrames).toBe(0);
      expect(executeMock).toHaveBeenCalledTimes(2);
    } finally {
      session.dispose();
    }
  });

  it("registers observed advanced assets without reading their bodies", async () => {
    executeMock.mockResolvedValueOnce([
      {
        documentId: "advanced-fixture",
        result: {
          origin: "https://example.test",
          urls: [
            {
              url: "https://example.test/scene.glb",
              source: "dom",
              observedSize: 104857600,
            },
            { url: "https://example.test/type.woff2", source: "dom" },
            { url: "https://example.test/base.ktx2", source: "dom" },
            { url: "https://other.test/foreign.glb", source: "dom" },
          ],
        },
      },
    ]);
    let state: PopupInspectionState | undefined;
    const session = createPopupSession((next) => {
      state = next;
    });
    try {
      await session.inspect(true);
      expect(
        state?.assets.map(({ format, category }) => [format, category]),
      ).toEqual([
        ["glb", "model"],
        ["woff2", "font"],
        ["ktx2", "image"],
        ["glb", "model"],
      ]);
      expect(executeMock).toHaveBeenCalledOnce();
      const model = state?.assets[0];
      if (!model) throw new Error("Missing model");
      expect(session.previewSource(model)).toBeNull();
      expect(session.canDownloadOriginal(model)).toBe(false);
    } finally {
      session.dispose();
    }
  });

  it("requires opt-in and bounds CORS reads for observed external models and textures", async () => {
    const url = "https://cdn.test/model.glb?version=1";
    const snapshot = [
      {
        documentId: "cdn-fixture",
        result: {
          origin: "https://example.test",
          urls: [
            { url, source: "dom", observedSize: 4096 },
            { url: "https://cdn.test/texture.ktx2", source: "dom" },
          ],
        },
      },
    ];
    let state: PopupInspectionState | undefined;
    const session = createPopupSession((next) => {
      state = next;
    });
    try {
      executeMock.mockResolvedValueOnce(snapshot);
      await session.inspect(false);
      expect(state?.assets).toHaveLength(0);
      executeMock.mockResolvedValueOnce(snapshot);
      await session.inspect(true);
      expect(state?.assets.map(({ format }) => format)).toEqual([
        "glb",
        "ktx2",
      ]);
      const model = state?.assets[0];
      if (!model) throw new Error("missing CDN model");
      expect(assetTrust(model)).toBe("unverified");
      expect(model.observedCdnAdvanced).toBe(true);
      expect(state?.assets[1]?.observedCdnAdvanced).toBe(true);
      expect(session.canDownloadOriginal(model)).toBe(false);
      expect(executeMock).toHaveBeenCalledTimes(2);
      await expect(session.readThumbnail(model)).rejects.toThrow();
      expect(executeMock).toHaveBeenCalledTimes(2);
      executeMock.mockResolvedValueOnce([
        { result: { failed: true, reason: "resource_read_failed" } },
      ]);
      await expect(session.read(model)).rejects.toThrow();
      expect(executeMock).toHaveBeenLastCalledWith(
        expect.objectContaining({
          target: { tabId: 42, documentIds: ["cdn-fixture"] },
          args: [url, 16 * 1024 * 1024, "https://example.test", true],
        }),
      );
    } finally {
      session.dispose();
    }
  });

  it("verifies observed model and texture candidates without mounting cards", async () => {
    vi.useFakeTimers();
    const origin = "https://example.test";
    const modelUrl = `${origin}/lamp.glb`;
    const textureUrl = `${origin}/lighting.hdr`;
    const identity = {
      frameId: 0,
      documentId: "independent-advanced",
      result: { generation: "a".repeat(32), href: activeUrl },
    };
    Object.assign(chrome, {
      storage: {
        session: {
          get: vi.fn(async () => ({ [detectionKey(42)]: origin })),
        },
      },
    });
    Object.assign(chrome.tabs, {
      query: vi.fn(async () => [{ id: 42, url: activeUrl, windowId: 7 }]),
    });
    executeMock.mockResolvedValueOnce([
      {
        ...identity,
        result: {
          ...identity.result,
          origin,
          urls: [
            { url: modelUrl, source: "dom", observedSize: 7.5 * 1024 * 1024 },
            { url: textureUrl, source: "dom" },
          ],
        },
      },
    ]);
    const inspection = vi
      .spyOn(advancedInspection, "inspectAdvancedAsset")
      .mockImplementation(async (blob, format) => {
        if (format === "hdr")
          return {
            kind: "texture",
            blob,
            details: {
              format: "hdr",
              width: 4,
              height: 4,
              depth: 1,
              levels: 1,
              layers: 1,
              faces: 1,
              encoding: "32-bit_rle_rgbe",
              validationStatus: "validated_payload",
            },
          };
        const bytes = new Uint8Array(await blob.arrayBuffer());
        return {
          kind: "model",
          format: "glb",
          blob,
          details: inspectModel(bytes, "glb"),
        };
      });
    const embedded = createFixtureAssets().models["textures/albedo.png"]?.[1];
    if (!embedded) throw new Error("missing embedded texture fixture");
    const extraction = vi
      .spyOn(assetWorker, "run")
      .mockResolvedValue(
        new Blob([new Uint8Array(embedded)], { type: "image/png" }),
      );
    let current: PopupInspectionState | undefined;
    const session = createPopupSession((state) => {
      current = state;
    });
    try {
      await session.inspect(true);
      const fixture = createFixtureAssets().models["fixture.glb"]?.[1];
      if (!fixture) throw new Error("missing GLB fixture");
      executeMock.mockImplementation(async ({ args }: { args: unknown[] }) => {
        if (args[0] === origin && args.length === 1) return [identity];
        if (args[0] === origin && args.length === 2)
          return [{ ...identity, result: { ...identity.result, origin } }];
        if (args[0] === modelUrl)
          return [
            {
              result: {
                mime: "model/gltf-binary",
                body: Buffer.from(fixture).toString("base64"),
              },
            },
          ];
        if (args[0] === textureUrl)
          return [{ result: { mime: "image/vnd.radiance", body: "UkdCRQ==" } }];
        throw new Error("Unexpected browser request");
      });
      await vi.advanceTimersByTimeAsync(1800);
      const model = current?.assets.find(({ name }) => name === "lamp.glb");
      const texture = current?.assets.find(
        ({ name }) => name === "lighting.hdr",
      );
      expect(model?.advancedMetadata?.kind).toBe("model");
      expect(model && assetTrust(model)).toBe("unverified");
      expect(texture?.advancedMetadata?.kind).toBe("texture");
      expect(texture && assetTrust(texture)).toBe("verified");
      const child = current?.assets.find((item) => item.embeddedTexture);
      expect(child?.embeddedTexture?.modelAssetId).toBe(model?.id);
      expect(child && assetTrust(child)).toBe("verified");
      expect(extraction).toHaveBeenCalledWith(
        expect.objectContaining({
          operation: "model.texture",
          imageIndex: child?.embeddedTexture?.imageIndex,
        }),
        expect.any(AbortSignal),
      );
      expect(inspection).toHaveBeenCalledTimes(2);
      expect(session.budgetSnapshot?.().pendingBytes).toBe(0);
    } finally {
      extraction.mockRestore();
      inspection.mockRestore();
      session.dispose();
      vi.useRealTimers();
    }
  });

  it("caps unknown-size CDN thumbnail reads without granting original export", async () => {
    vi.useFakeTimers();
    const origin = "https://example.test";
    const url = "https://cdn.test/unknown.glb";
    const generation = "c".repeat(32);
    Object.assign(chrome, {
      storage: {
        session: {
          get: vi.fn(async () => ({ [detectionKey(42)]: origin })),
        },
      },
    });
    Object.assign(chrome.tabs, {
      query: vi.fn(async () => [{ id: 42, url: activeUrl, windowId: 7 }]),
    });
    const identity = {
      frameId: 0,
      documentId: "cdn-automatic",
      result: { generation, href: activeUrl },
    };
    executeMock.mockResolvedValueOnce([
      {
        ...identity,
        result: {
          ...identity.result,
          origin,
          urls: [{ url, source: "dom" }],
        },
      },
    ]);
    let current: PopupInspectionState | undefined;
    const session = createPopupSession((state) => {
      current = state;
    });
    try {
      await session.inspect(true);
      const model = current?.assets[0];
      if (!model) throw new Error("missing CDN fixture");
      expect(model.observedCdnAdvanced).toBe(true);
      expect(model.observedSize).toBeUndefined();
      expect(executeMock).toHaveBeenCalledOnce();
      const render = vi.fn(async () => new Blob());
      const signal = new AbortController().signal;
      executeMock.mockResolvedValueOnce([identity]).mockResolvedValueOnce([
        {
          result: {
            body: Buffer.alloc(MAX_MODEL_BYTES + 1).toString("base64"),
            mime: "model/gltf-binary",
          },
        },
      ]);
      executeMock
        .mockResolvedValueOnce([{ result: null }])
        .mockResolvedValueOnce([{ result: null }])
        .mockResolvedValueOnce([identity])
        .mockResolvedValueOnce([identity])
        .mockResolvedValueOnce([{ result: { reason: "unavailable" } }])
        .mockResolvedValueOnce([{ result: {} }])
        .mockResolvedValueOnce([identity]);
      await expect(
        session.renderThumbnail(model, signal, render),
      ).rejects.toThrow("body size");
      expect(executeMock).toHaveBeenCalledWith(
        expect.objectContaining({
          target: { tabId: 42, documentIds: ["cdn-automatic"] },
          args: [url, MAX_MODEL_BYTES, origin, true],
        }),
      );
      expect(executeMock).toHaveBeenCalledWith(
        expect.objectContaining({
          args: [url, origin, 0, 12, null, true],
        }),
      );
      expect(render).not.toHaveBeenCalled();
      expect(session.budgetSnapshot?.().pendingBytes).toBe(0);
      expect(assetTrust(model)).toBe("unverified");
      expect(session.canDownloadOriginal(model)).toBe(false);
    } finally {
      session.dispose();
      vi.useRealTimers();
    }
  });

  it("starts full GLB inspection even when both partial reads fail", async () => {
    const { inspectObservedGlbRanges } = await import(
      "../lib/assets/glb-thumbnail"
    );
    const bytes = createFixtureAssets().models["fixture.glb"]?.[1];
    if (!bytes) throw new Error("missing GLB fixture");
    const sourceBytes = 41 * 1024 * 1024;
    const details = inspectModel(new Uint8Array(bytes), "glb");
    const worker = vi.spyOn(assetWorker, "run").mockResolvedValue({
      details,
      dependencies: [],
      sourceBytes,
    });
    executeMock
      .mockResolvedValueOnce([{ result: null }])
      .mockResolvedValueOnce([{ result: null }])
      .mockResolvedValueOnce([
        { result: { size: sourceBytes, mime: "application/octet-stream" } },
      ])
      .mockResolvedValueOnce([{ result: {} }]);
    try {
      const result = await inspectObservedGlbRanges(
        42,
        "cdn-large",
        "https://example.test",
        "https://cdn.test/model.glb",
        new AbortController().signal,
      );
      expect(result).toMatchObject({ sourceBytes, streamed: true });
      expect(worker).toHaveBeenCalledOnce();
      expect(worker).toHaveBeenCalledWith(
        expect.objectContaining({
          operation: "model.stream",
          size: sourceBytes,
          preview: false,
        }),
        expect.any(AbortSignal),
        undefined,
      );
      // One chunk is read ahead while the Worker starts.
      expect(executeMock).toHaveBeenCalledTimes(5);
      expect(executeMock).toHaveBeenLastCalledWith(
        expect.objectContaining({
          args: expect.arrayContaining(["close", "model/gltf-binary"]),
        }),
      );
    } finally {
      worker.mockRestore();
    }
  });

  it("verifies and prepares a 41 MiB observed model in one transfer", async () => {
    vi.useFakeTimers();
    const origin = "https://example.test";
    const url = "https://cdn.test/large.glb";
    const identity = {
      frameId: 0,
      documentId: "large-detail",
      result: { generation: "a".repeat(32), href: activeUrl },
    };
    Object.assign(chrome, {
      storage: {
        session: {
          get: vi.fn(async () => ({ [detectionKey(42)]: origin })),
        },
      },
    });
    Object.assign(chrome.tabs, {
      query: vi.fn(async () => [{ id: 42, url: activeUrl, windowId: 7 }]),
    });
    const bytes = createFixtureAssets().models["fixture.glb"]?.[1];
    if (!bytes) throw new Error("missing model fixture");
    const preview = new Blob([new Uint8Array(bytes)], {
      type: "model/gltf-binary",
    });
    const size = 41 * 1024 * 1024;
    const details = {
      ...inspectModel(new Uint8Array(bytes), "glb"),
      geometryPayload: "checked" as const,
      packageReady: false,
    };
    executeMock.mockResolvedValueOnce([
      {
        ...identity,
        result: {
          ...identity.result,
          origin,
          urls: [{ url, source: "dom", observedSize: size }],
        },
      },
    ]);
    let current: PopupInspectionState | undefined;
    const session = createPopupSession((state) => {
      current = state;
    });
    const worker = vi.spyOn(assetWorker, "run").mockResolvedValue({
      details,
      dependencies: [],
      sourceBytes: size,
      preview,
      previewDetail: "textures_reduced",
    });
    try {
      await session.inspect(true);
      const model = current?.assets[0];
      if (!model) throw new Error("missing observed model");
      executeMock.mockImplementation(async ({ args }: { args: unknown[] }) => {
        if (args[0] === origin && args.length === 1) return [identity];
        if (args[1] === "open")
          return [{ result: { size, mime: "application/octet-stream" } }];
        if (args[1] === "close") return [{ result: {} }];
        throw new Error("Unexpected browser request");
      });
      const controller = new AbortController();
      const result = await session.readObservedGlbPreview(
        model,
        controller.signal,
        vi.fn(),
      );
      expect(result).toMatchObject({
        kind: "model",
        texturesReduced: true,
        sourceBytes: size,
        blob: preview,
      });
      expect(result).not.toHaveProperty("reduced");
      expect(worker).toHaveBeenCalledOnce();
      expect(worker).toHaveBeenCalledWith(
        expect.objectContaining({
          operation: "model.stream",
          preview: "detail",
        }),
        expect.any(AbortSignal),
        expect.any(Function),
      );
      expect(current?.assets[0]?.originalDownloadState).toBe(
        "unverified_allowed",
      );
      controller.abort();
      expect(session.budgetSnapshot?.().pendingBytes).toBe(0);
    } finally {
      worker.mockRestore();
      session.dispose();
      vi.useRealTimers();
    }
  });

  it("retains external GLB prefix metadata when geometry ranges are unavailable", async () => {
    const origin = "https://example.test";
    const url = "https://cdn.test/large.glb";
    const identity = {
      frameId: 0,
      documentId: "cdn-large",
      result: { generation: "e".repeat(32), href: activeUrl },
    };
    Object.assign(chrome, {
      storage: {
        session: {
          get: vi.fn(async () => ({ [detectionKey(42)]: origin })),
        },
      },
    });
    Object.assign(chrome.tabs, {
      query: vi.fn(async () => [{ id: 42, url: activeUrl, windowId: 7 }]),
    });
    const bytes = createFixtureAssets().models["fixture.glb"]?.[1];
    if (!bytes) throw new Error("missing model fixture");
    const size = 100 * 1024 * 1024;
    const lead = Buffer.from(bytes.subarray(0, 20));
    lead.writeUInt32LE(size, 8);
    const jsonLength = lead.readUInt32LE(12);
    const details = {
      ...inspectModel(new Uint8Array(bytes), "glb"),
      validationCoverage: "prefix_only" as const,
      packageReady: false,
    };
    const worker = vi.spyOn(assetWorker, "run").mockResolvedValue({
      details,
      dependencies: [],
    });
    executeMock.mockResolvedValueOnce([
      {
        ...identity,
        result: {
          ...identity.result,
          origin,
          urls: [{ url, source: "dom", observedSize: size }],
        },
      },
    ]);
    let current: PopupInspectionState | undefined;
    const session = createPopupSession((state) => {
      current = state;
    });
    try {
      await session.inspect(true);
      const model = current?.assets[0];
      if (!model) throw new Error("missing large CDN model");
      executeMock
        .mockResolvedValueOnce([identity])
        .mockResolvedValueOnce([{ result: null }])
        .mockResolvedValueOnce([
          {
            result: {
              size,
              prefix: lead.subarray(0, 12).toString("base64"),
              header: lead.subarray(12).toString("base64"),
              json: bytes.subarray(20, 20 + jsonLength).toString("base64"),
            },
          },
        ])
        .mockResolvedValueOnce([identity])
        .mockResolvedValueOnce([identity])
        .mockResolvedValueOnce([{ result: { reason: "unavailable" } }])
        .mockResolvedValueOnce([{ result: {} }])
        .mockResolvedValueOnce([identity]);
      const render = vi.fn(async () => new Blob());
      await expect(
        session.renderThumbnail(model, new AbortController().signal, render),
      ).rejects.toThrow("GLB range unavailable");
      expect(worker).toHaveBeenCalledWith(
        expect.objectContaining({ operation: "model.metadata.ranges" }),
        expect.any(AbortSignal),
      );
      expect(render).not.toHaveBeenCalled();
      const checked = current?.assets[0];
      if (!checked) throw new Error("missing inspected model");
      expect(checked).toMatchObject({
        size,
        status: "ready",
        advancedThumbnailStatus: "rendering_failed",
        advancedMetadata: {
          kind: "model",
          meshes: details.meshes,
          triangles: details.geometry.triangles,
          coverage: "prefix_only",
        },
      });
      expect(assetTrust(checked)).toBe("unverified");
      expect(session.budgetSnapshot?.().pendingBytes).toBe(0);
    } finally {
      worker.mockRestore();
      session.dispose();
    }
  });

  it("publishes inspected model metadata before rendering and reuses the original even when preview fails", async () => {
    const origin = "https://example.test";
    const url = "https://cdn.test/model.glb";
    const identity = {
      frameId: 0,
      documentId: "cdn-metadata",
      result: { generation: "d".repeat(32), href: activeUrl },
    };
    Object.assign(chrome, {
      storage: {
        session: {
          get: vi.fn(async () => ({ [detectionKey(42)]: origin })),
        },
      },
    });
    Object.assign(chrome.tabs, {
      query: vi.fn(async () => [{ id: 42, url: activeUrl, windowId: 7 }]),
    });
    const bytes = createFixtureAssets().models["fixture.glb"]?.[1];
    if (!bytes) throw new Error("missing model fixture");
    const details = inspectModel(new Uint8Array(bytes), "glb");
    const inspect = vi
      .spyOn(advancedInspection, "inspectAdvancedAsset")
      .mockImplementation(async (blob) => ({
        kind: "model",
        details,
        format: "glb",
        blob,
      }));
    executeMock.mockResolvedValueOnce([
      {
        ...identity,
        result: {
          ...identity.result,
          origin,
          urls: [{ url, source: "dom" }],
        },
      },
    ]);
    let current: PopupInspectionState | undefined;
    const session = createPopupSession((state) => {
      current = state;
    });
    try {
      await session.inspect(true);
      const model = current?.assets[0];
      if (!model) throw new Error("missing CDN model");
      executeMock
        .mockResolvedValueOnce([identity])
        .mockResolvedValueOnce([
          {
            result: {
              body: bytes.toString("base64"),
              mime: "model/gltf-binary",
            },
          },
        ])
        .mockResolvedValueOnce([identity]);
      const render = vi.fn(async () => {
        expect(current?.assets[0]?.size).toBe(bytes.length);
        expect(current?.assets[0]?.advancedMetadata).toEqual({
          kind: "model",
          triangles: details.geometry.triangles,
          meshes: details.meshes,
          coverage: details.validationCoverage,
        });
        throw new Error("GPU unavailable");
      });
      await expect(
        session.renderThumbnail(model, new AbortController().signal, render),
      ).rejects.toThrow("GPU unavailable");
      const checked = current?.assets[0];
      if (!checked) throw new Error("missing checked model");
      expect(checked.advancedThumbnailStatus).toBe("rendering_failed");
      expect(assetTrust(checked)).toBe("unverified");
      const read = await session.read(checked);
      expect(new Uint8Array(await read.arrayBuffer())).toEqual(
        new Uint8Array(bytes),
      );
      expect(inspect).toHaveBeenCalledOnce();
      expect(executeMock).toHaveBeenCalledTimes(4);
      const child = current?.assets.find((asset) => asset.embeddedTexture);
      if (!child) throw new Error("missing embedded texture");
      expect(child.textureUsage?.map((usage) => usage.role)).toContain(
        "Base Color",
      );
      expect(child.embeddedTexture?.modelAssetId).toBe(model.id);
      const original = createFixtureAssets().models["textures/albedo.png"]?.[1];
      if (!original) throw new Error("missing texture fixture");
      const textureWorker = vi
        .spyOn(assetWorker, "run")
        .mockResolvedValue(
          new Blob([new Uint8Array(original)], { type: "image/png" }),
        );
      try {
        executeMock
          .mockResolvedValueOnce([identity])
          .mockResolvedValueOnce([identity]);
        const extracted = await session.read(child);
        expect(new Uint8Array(await extracted.arrayBuffer())).toEqual(
          new Uint8Array(original),
        );
        expect(textureWorker).toHaveBeenCalledWith(
          expect.objectContaining({
            operation: "model.texture",
            imageIndex: child.embeddedTexture?.imageIndex,
            format: "glb",
          }),
          expect.any(AbortSignal),
        );
        expect(
          current?.assets.filter((asset) => asset.embeddedTexture),
        ).toHaveLength(1);
        expect(executeMock).toHaveBeenCalledTimes(6);
        expect(session.budgetSnapshot?.().pendingBytes).toBe(0);
        session.clear();
        await expect(session.read(child)).rejects.toThrow();
        expect(current?.assets).toHaveLength(0);
      } finally {
        textureWorker.mockRestore();
      }
    } finally {
      session.dispose();
      inspect.mockRestore();
    }
  });

  it("links only an exact observed raster dependency to its model", async () => {
    const origin = "https://example.test";
    const url = "https://cdn.test/models/fixture.gltf";
    const texture = "https://cdn.test/models/textures/albedo.png";
    const other = `${texture}?version=2`;
    const unrelated = "https://cdn.test/models/unrelated.jpg";
    const identity = {
      frameId: 0,
      documentId: "texture-doc",
      result: { generation: "c".repeat(32), href: activeUrl },
    };
    Object.assign(chrome, {
      storage: {
        session: {
          get: vi.fn(async () => ({ [detectionKey(42)]: origin })),
        },
      },
    });
    Object.assign(chrome.tabs, {
      query: vi.fn(async () => [{ id: 42, url: activeUrl, windowId: 7 }]),
    });
    const bytes = createFixtureAssets().models["fixture.gltf"]?.[1];
    if (!bytes) throw new Error("missing model fixture");
    const dependencies: DependencyResolutionRequest[] = [];
    const details = inspectModel(new Uint8Array(bytes), "gltf", {
      resolveDependency: (dependency) => {
        dependencies.push(dependency);
        return { status: "missing", matchedAsset: null };
      },
    });
    const inspect = vi
      .spyOn(advancedInspection, "inspectAdvancedAsset")
      .mockImplementation(async (blob) => ({
        kind: "model",
        details,
        dependencies,
        format: "gltf",
        blob,
      }));
    executeMock.mockResolvedValueOnce([
      {
        ...identity,
        result: {
          ...identity.result,
          origin,
          urls: [
            { url, source: "dom" },
            { url: other, source: "dom" },
          ],
          textureCandidates: [
            { url: texture, source: "dom" },
            { url: unrelated, source: "dom" },
          ],
        },
      },
    ]);
    let current: PopupInspectionState | undefined;
    const session = createPopupSession((state) => {
      current = state;
    });
    try {
      await session.inspect(true);
      const model = current?.assets.find((asset) => asset.category === "model");
      if (!model) throw new Error("missing model");
      expect(current?.assets).toHaveLength(2);
      executeMock.mockResolvedValueOnce([
        {
          result: {
            body: bytes.toString("base64"),
            mime: "model/gltf+json",
          },
        },
      ]);
      await session.read(model);
      const linked = current?.assets.filter((asset) => asset.textureUsage);
      expect(linked).toHaveLength(1);
      expect(linked?.[0]?.textureUsage?.[0]).toMatchObject({
        modelAssetId: model.id,
        role: "Base Color",
      });
      expect(current?.assets).toHaveLength(3);
      expect(executeMock).toHaveBeenCalledTimes(2);
      await session.read(model);
      expect(current?.assets).toHaveLength(3);
      expect(executeMock).toHaveBeenCalledTimes(2);
    } finally {
      session.dispose();
      inspect.mockRestore();
    }
  });

  it("caps the automatic model reader and rejects stale or unapproved documents", async () => {
    const origin = "https://example.test";
    const bodyUrl = `${origin}/observed.glb`;
    const generation = "a".repeat(32);
    let allowed = true;
    Object.assign(chrome, {
      storage: {
        session: {
          get: vi.fn(async () => ({
            [detectionKey(42)]: allowed ? origin : null,
          })),
        },
      },
    });
    Object.assign(chrome.tabs, {
      query: vi.fn(async () => [{ id: 42, url: activeUrl, windowId: 7 }]),
    });
    const documentResult = {
      frameId: 0,
      documentId: "advanced-doc",
      result: { generation, href: activeUrl },
    };
    executeMock.mockResolvedValueOnce([
      {
        ...documentResult,
        result: {
          ...documentResult.result,
          origin,
          urls: [
            { url: bodyUrl, source: "dom", observedSize: 1024 },
            { url: `${origin}/unknown.glb`, source: "dom" },
            {
              url: `${origin}/large.glb`,
              source: "dom",
              observedSize: MAX_ASSET_BYTES + 1,
            },
          ],
        },
      },
    ]);
    let current: PopupInspectionState | undefined;
    const session = createPopupSession((state) => {
      current = state;
    });
    try {
      await session.inspect(true);
      const [model, unknown, large] = current?.assets ?? [];
      if (!model || !unknown || !large) throw new Error("missing fixtures");
      const render = vi.fn(async () => new Blob());
      const signal = new AbortController().signal;
      allowed = false;
      await expect(
        session.renderThumbnail(model, signal, render),
      ).rejects.toThrow();
      expect(executeMock).toHaveBeenCalledOnce();
      allowed = true;
      executeMock.mockResolvedValueOnce([
        {
          ...documentResult,
          result: { ...documentResult.result, generation: "b".repeat(32) },
        },
      ]);
      await expect(
        session.renderThumbnail(model, signal, render),
      ).rejects.toThrow();
      expect(executeMock).toHaveBeenCalledTimes(2);
      executeMock
        .mockResolvedValueOnce([documentResult])
        .mockResolvedValueOnce([
          {
            result: {
              body: Buffer.alloc(MAX_MODEL_BYTES + 1).toString("base64"),
              mime: "model/gltf-binary",
            },
          },
        ]);
      await expect(
        session.renderThumbnail(model, signal, render),
      ).rejects.toThrow("body size");
      expect(executeMock).toHaveBeenCalledWith(
        expect.objectContaining({
          target: { tabId: 42, documentIds: ["advanced-doc"] },
          args: [bodyUrl, MAX_MODEL_BYTES, origin, false],
        }),
      );
      expect(session.budgetSnapshot?.().pendingBytes).toBe(0);
      expect(render).not.toHaveBeenCalled();
      expect(assetTrust(model)).toBe("unverified");
    } finally {
      session.dispose();
    }
  });

  it("discovers external fonts only after opt-in, with document-scoped reads", async () => {
    const url = "https://cdn.test/roboto.woff2";
    const snapshot = [
      {
        documentId: "font-fixture",
        result: {
          origin: "https://example.test",
          urls: [{ url, source: "dom", observedSize: 8192 }],
        },
      },
    ];
    let current: PopupInspectionState | undefined;
    const session = createPopupSession((next) => {
      current = next;
    });
    try {
      executeMock.mockResolvedValueOnce(snapshot);
      await session.inspect(false);
      expect(current?.assets).toHaveLength(0);
      executeMock.mockResolvedValueOnce(snapshot);
      await session.inspect(true);
      expect(current?.assets[0]).toMatchObject({
        category: "font",
        format: "woff2",
        observedSize: 8192,
      });
      const font = current?.assets[0];
      if (!font) throw new Error("missing font");
      expect(session.previewSource(font)).toBeNull();
      expect(executeMock).toHaveBeenCalledTimes(2);
      executeMock.mockResolvedValueOnce([
        { result: { mime: "text/html", body: "YWJj" } },
      ]);
      await expect(session.read(font)).rejects.toThrow();
      expect(executeMock).toHaveBeenLastCalledWith(
        expect.objectContaining({
          target: { tabId: 42, documentIds: ["font-fixture"] },
          args: [url, 5 * 1024 * 1024, "https://example.test", true],
        }),
      );
    } finally {
      session.dispose();
    }
  });

  it("keeps font kit subsets separate and validates actual font signatures", async () => {
    const urls = ["one", "two"].map(
      (kit) => `https://cdn.test/font?kit=${kit}`,
    );
    let current: PopupInspectionState | undefined;
    const session = createPopupSession((next) => {
      current = next;
    });
    executeMock.mockResolvedValueOnce([
      {
        documentId: "font-kits",
        result: {
          origin: "https://example.test",
          urls: urls.map((url) => ({
            url,
            source: "dom",
            fontEvidence: true,
          })),
        },
      },
    ]);
    try {
      await session.inspect(true);
      expect(current?.assets).toHaveLength(2);
      const [first, second] = current?.assets ?? [];
      if (!first || !second) throw new Error("missing font candidates");
      expect(first.id).not.toBe(second.id);
      expect(first).toMatchObject({ category: "font", format: "unknown" });
      expect(second).toMatchObject({ category: "font", format: "unknown" });
      executeMock.mockResolvedValueOnce([
        { result: { mime: "font/woff2", body: "YWJj" } },
      ]);
      await expect(session.read(first)).rejects.toThrow();
      expect(assetTrust(current?.assets[0] ?? first)).toBe("unsafe");
      expect(session.sourceDetails(second)?.url).toBe(urls[1]);
      // Stub the already existing structure validator, not the MIME/signature gate.
      const worker = vi.spyOn(assetWorker, "run").mockResolvedValue({
        format: "woff2",
        family: "Example",
        fullName: "Example Regular",
        postscript: "Example-Regular",
        ascent: 800,
        descent: -200,
        width: 500,
        style: "Regular",
        license: "",
        glyphs: 2,
        weight: 400,
        unitsPerEm: 1000,
        sampleCoverage: "Aa",
        axes: [],
      });
      try {
        executeMock.mockResolvedValueOnce([
          { result: { mime: "font/woff2", body: "d09GMgAAAAA=" } },
        ]);
        expect((await session.read(second)).type).toBe("font/woff2");
        expect(worker).toHaveBeenCalledWith(
          expect.objectContaining({
            operation: "font.inspect",
            format: "woff2",
          }),
          expect.any(AbortSignal),
        );
        const checked = current?.assets.find((item) => item.id === second.id);
        expect(checked).toMatchObject({
          format: "woff2",
          name: "font.woff2",
          fontFace: { family: "Example" },
          status: "ready",
          formatConfidence: "confirmed",
        });
        expect(assetTrust(checked ?? second)).toBe("verified");
      } finally {
        worker.mockRestore();
      }
    } finally {
      session.dispose();
    }
  });

  it("verifies an extensionless font with only one read reservation", async () => {
    const origin = "https://example.test";
    const url = "https://cdn.test/font?kit=one";
    const generation = "c".repeat(32);
    Object.assign(chrome, {
      storage: {
        session: {
          get: vi.fn(async () => ({ [detectionKey(42)]: origin })),
        },
      },
    });
    Object.assign(chrome.tabs, {
      query: vi.fn(async () => [{ id: 42, url: activeUrl, windowId: 7 }]),
    });
    const identity = {
      frameId: 0,
      documentId: "font-reservation",
      result: { generation, href: activeUrl },
    };
    executeMock.mockResolvedValueOnce([
      {
        ...identity,
        result: {
          ...identity.result,
          origin,
          urls: [
            { url, source: "dom", fontEvidence: true, observedSize: 1200 },
          ],
        },
      },
    ]);
    let current: PopupInspectionState | undefined;
    const session = createPopupSession((state) => {
      current = state;
    });
    const worker = vi.spyOn(assetWorker, "run").mockResolvedValue({
      format: "woff2",
      family: "Example",
      fullName: "Example Regular",
      postscript: "Example-Regular",
      ascent: 800,
      descent: -200,
      width: 500,
      style: "Regular",
      license: "",
      glyphs: 2,
      weight: 400,
      unitsPerEm: 1000,
      sampleCoverage: "Aa",
      axes: [],
    });
    try {
      await session.inspect(true);
      const font = current?.assets[0];
      if (!font) throw new Error("Missing font fixture");
      executeMock
        .mockResolvedValueOnce([identity])
        .mockImplementationOnce(async () => {
          expect(session.budgetSnapshot?.().inFlightReads).toBe(1);
          return [{ result: { mime: "font/woff2", body: "d09GMgAAAAA=" } }];
        })
        .mockResolvedValueOnce([identity]);
      const render = vi.fn(async () => {
        expect(session.budgetSnapshot?.().inFlightReads).toBe(0);
        return new Blob(["png"], { type: "image/png" });
      });
      await session.renderThumbnail(font, new AbortController().signal, render);
      expect(render).toHaveBeenCalledOnce();
      expect(current?.assets[0]?.format).toBe("woff2");
      expect(assetTrust(current?.assets[0] ?? font)).toBe("verified");
      expect(session.budgetSnapshot?.().pendingBytes).toBe(0);
      expect(session.verificationProgress?.get(font.id)).toBeUndefined();
    } finally {
      worker.mockRestore();
      session.dispose();
    }
  });

  it("keeps a shared font read alive after its thumbnail is cancelled", async () => {
    const origin = "https://example.test";
    const url = "https://cdn.test/font?kit=one";
    const generation = "c".repeat(32);
    Object.assign(chrome, {
      storage: {
        session: {
          get: vi.fn(async () => ({ [detectionKey(42)]: origin })),
        },
      },
    });
    Object.assign(chrome.tabs, {
      query: vi.fn(async () => [{ id: 42, url: activeUrl, windowId: 7 }]),
    });
    const identity = {
      frameId: 0,
      documentId: "font-reservation",
      result: { generation, href: activeUrl },
    };
    executeMock.mockResolvedValueOnce([
      {
        ...identity,
        result: {
          ...identity.result,
          origin,
          urls: [
            { url, source: "dom", fontEvidence: true, observedSize: 1200 },
          ],
        },
      },
    ]);
    let current: PopupInspectionState | undefined;
    const session = createPopupSession((state) => {
      current = state;
    });
    const worker = vi.spyOn(assetWorker, "run").mockResolvedValue({
      format: "woff2",
      family: "Example",
      fullName: "Example Regular",
      postscript: "Example-Regular",
      ascent: 800,
      descent: -200,
      width: 500,
      style: "Regular",
      license: "",
      glyphs: 2,
      weight: 400,
      unitsPerEm: 1000,
      sampleCoverage: "Aa",
      axes: [],
    });
    try {
      await session.inspect(true);
      const font = current?.assets[0];
      if (!font) throw new Error("Missing font fixture");
      const response = [
        { result: { mime: "font/woff2", body: "d09GMgAAAAA=" } },
      ];
      let finish = () => {};
      const readBody = vi.fn(
        () =>
          new Promise<typeof response>((resolve) => {
            finish = () => resolve(response);
          }),
      );
      executeMock
        .mockResolvedValueOnce([identity])
        .mockImplementationOnce(readBody);
      const controller = new AbortController();
      const render = vi.fn(async () => new Blob());
      const thumbnail = session.renderThumbnail(
        font,
        controller.signal,
        render,
      );
      const rejected = expect(thumbnail).rejects.toThrow();
      await vi.waitFor(() => expect(readBody).toHaveBeenCalledOnce());
      const shared = session.read(font);
      controller.abort();
      finish();
      expect((await shared).type).toBe("font/woff2");
      await rejected;
      expect(render).not.toHaveBeenCalled();
      expect(readBody).toHaveBeenCalledOnce();
      expect(worker).toHaveBeenCalledOnce();
      expect(current?.assets[0]?.format).toBe("woff2");
      expect(assetTrust(current?.assets[0] ?? font)).toBe("verified");
      expect(session.budgetSnapshot?.().pendingBytes).toBe(0);
      expect(session.verificationProgress?.get(font.id)).toBeUndefined();
    } finally {
      worker.mockRestore();
      session.dispose();
    }
  });

  it("verifies observed fonts without mounting their thumbnail cards", async () => {
    vi.useFakeTimers();
    const origin = "https://example.test";
    const generation = "d".repeat(32);
    const identity = {
      frameId: 0,
      documentId: "font-verification",
      result: { generation, href: activeUrl },
    };
    Object.assign(chrome, {
      storage: {
        session: {
          get: vi.fn(async () => ({ [detectionKey(42)]: origin })),
        },
      },
    });
    Object.assign(chrome.tabs, {
      query: vi.fn(async () => [{ id: 42, url: activeUrl, windowId: 7 }]),
    });
    executeMock.mockResolvedValueOnce([
      {
        ...identity,
        result: {
          ...identity.result,
          origin,
          urls: ["one", "two"].map((kit) => ({
            url: `https://cdn.test/font?kit=${kit}`,
            source: "dom",
            fontEvidence: true,
            observedSize: 1200,
          })),
        },
      },
    ]);
    let current: PopupInspectionState | undefined;
    const session = createPopupSession((state) => {
      current = state;
    });
    const worker = vi.spyOn(assetWorker, "run").mockResolvedValue({
      format: "woff2",
      family: "Example",
      fullName: "Example Regular",
      postscript: "Example-Regular",
      ascent: 800,
      descent: -200,
      width: 500,
      style: "Regular",
      license: "",
      glyphs: 2,
      weight: 400,
      unitsPerEm: 1000,
      sampleCoverage: "Aa",
      axes: [],
    });
    try {
      await session.inspect(true);
      const fontResponse = [
        { result: { mime: "font/woff2", body: "d09GMgAAAAA=" } },
      ];
      executeMock
        .mockResolvedValueOnce([identity])
        .mockResolvedValueOnce(fontResponse)
        .mockResolvedValueOnce([identity])
        .mockResolvedValueOnce(fontResponse);
      await vi.advanceTimersByTimeAsync(1000);
      expect(current?.assets).toHaveLength(2);
      expect(
        current?.assets.every((asset) => assetTrust(asset) === "verified"),
      ).toBe(true);
      expect(worker).toHaveBeenCalledTimes(2);
      expect(session.budgetSnapshot?.().pendingBytes).toBe(0);
    } finally {
      worker.mockRestore();
      session.dispose();
      vi.useRealTimers();
    }
  });

  it("keeps discovering assets and verifies the next font after a stalled read", async () => {
    vi.useFakeTimers();
    const origin = "https://example.test";
    const generation = "d".repeat(32);
    const identity = {
      frameId: 0,
      documentId: "font-verification",
      result: { generation, href: activeUrl },
    };
    Object.assign(chrome, {
      storage: {
        session: {
          get: vi.fn(async () => ({ [detectionKey(42)]: origin })),
        },
      },
    });
    Object.assign(chrome.tabs, {
      query: vi.fn(async () => [{ id: 42, url: activeUrl, windowId: 7 }]),
    });
    executeMock.mockResolvedValueOnce([
      {
        ...identity,
        result: {
          ...identity.result,
          origin,
          urls: ["one", "two"].map((kit) => ({
            url: `https://cdn.test/font?kit=${kit}`,
            source: "dom",
            fontEvidence: true,
            observedSize: 1200,
          })),
        },
      },
    ]);
    let current: PopupInspectionState | undefined;
    const session = createPopupSession((state) => {
      current = state;
    });
    const worker = vi.spyOn(assetWorker, "run").mockResolvedValue({
      format: "woff2",
      family: "Example",
      fullName: "Example Regular",
      postscript: "Example-Regular",
      ascent: 800,
      descent: -200,
      width: 500,
      style: "Regular",
      license: "",
      glyphs: 2,
      weight: 400,
      unitsPerEm: 1000,
      sampleCoverage: "Aa",
      axes: [],
    });
    try {
      await session.inspect(true);
      const firstId = current?.assets[0]?.id;
      const secondId = current?.assets[1]?.id;
      executeMock.mockImplementation(async ({ args }: { args: unknown[] }) => {
        if (args[0] === origin && args.length === 1) return [identity];
        if (args[0] === origin && args.length === 2) {
          return [
            {
              ...identity,
              result: {
                ...identity.result,
                origin,
                limitReached: true,
                urls: [{ url: `${origin}/late.png`, source: "dom" }],
              },
            },
          ];
        }
        if (args[0] === "https://cdn.test/font?kit=one") {
          return new Promise(() => {});
        }
        if (args[0] === "https://cdn.test/font?kit=two") {
          return [{ result: { mime: "font/woff2", body: "d09GMgAAAAA=" } }];
        }
        throw new Error("Unexpected browser request");
      });
      await vi.advanceTimersByTimeAsync(2500);
      expect(current?.assets).toHaveLength(3);
      expect(current?.assets[0]?.id).toBe(firstId);
      expect(current?.assets[0]?.status).toBe("loading");
      expect(current?.discoveryLimitReached).toBe(true);
      await vi.advanceTimersByTimeAsync(11_000);
      const first = current?.assets.find((asset) => asset.id === firstId);
      const second = current?.assets.find((asset) => asset.id === secondId);
      expect(first?.status).toBe("source_unavailable");
      expect(second?.status).toBe("ready");
      expect(worker).toHaveBeenCalledOnce();
      expect(session.budgetSnapshot?.().pendingBytes).toBe(0);
    } finally {
      worker.mockRestore();
      session.dispose();
      vi.useRealTimers();
    }
  });

  it("automatically verifies 68 mixed assets without waiting for a stalled font", async () => {
    vi.useFakeTimers();
    const origin = "https://example.test";
    const generation = "e".repeat(32);
    const identity = {
      frameId: 0,
      documentId: "mixed-verification",
      result: { generation, href: activeUrl },
    };
    Object.assign(chrome, {
      storage: {
        session: {
          get: vi.fn(async () => ({ [detectionKey(42)]: origin })),
        },
      },
    });
    Object.assign(chrome.tabs, {
      query: vi.fn(async () => [{ id: 42, url: activeUrl, windowId: 7 }]),
    });
    const fonts = Array.from({ length: 20 }, (_, i) => ({
      url: `https://cdn.test/font?kit=${i}`,
      source: "dom",
      fontEvidence: true,
      observedSize: 1200,
    }));
    const images = Array.from({ length: 48 }, (_, i) => ({
      url: `${origin}/image-${i}.png`,
      source: "dom",
      observedSize: 128,
    }));
    executeMock.mockResolvedValueOnce([
      {
        ...identity,
        result: {
          ...identity.result,
          origin,
          urls: [...fonts, ...images],
        },
      },
    ]);
    let current: PopupInspectionState | undefined;
    const session = createPopupSession((state) => {
      current = state;
    });
    const worker = vi.spyOn(assetWorker, "run").mockResolvedValue({
      format: "woff2",
      family: "Example",
      fullName: "Example Regular",
      postscript: "Example-Regular",
      ascent: 800,
      descent: -200,
      width: 500,
      style: "Regular",
      license: "",
      glyphs: 2,
      weight: 400,
      unitsPerEm: 1000,
      sampleCoverage: "Aa",
      axes: [],
    });
    const reads = new Map<string, number>();
    let peakReads = 0;
    let peakBytes = 0;
    try {
      await session.inspect(true);
      expect(current?.assets).toHaveLength(68);
      executeMock.mockImplementation(async ({ args }: { args: unknown[] }) => {
        if (args[0] === origin && args.length === 1) return [identity];
        if (args[0] === origin && args.length === 2)
          return [{ ...identity, result: { ...identity.result, origin } }];
        const url = String(args[0]);
        reads.set(url, (reads.get(url) ?? 0) + 1);
        const budget = session.budgetSnapshot?.();
        peakReads = Math.max(peakReads, budget?.inFlightReads ?? 0);
        peakBytes = Math.max(peakBytes, budget?.pendingBytes ?? 0);
        if (url === fonts[0]?.url) return new Promise(() => {});
        if (fonts.some((item) => item.url === url))
          return [{ result: { mime: "font/woff2", body: "d09GMgAAAAA=" } }];
        if (images.some((item) => item.url === url))
          return [{ result: { mime: "image/png", body: PNG_16X16 } }];
        throw new Error("Unexpected browser request");
      });
      await vi.advanceTimersByTimeAsync(3000);
      expect(
        current?.assets.filter(
          (asset) =>
            asset.category === "image" && assetTrust(asset) === "verified",
        ),
      ).toHaveLength(48);
      expect(current?.assets[0]?.status).toBe("loading");
      await vi.advanceTimersByTimeAsync(12_000);
      expect(current?.assets).toHaveLength(68);
      expect(
        current?.assets.filter((asset) => assetTrust(asset) === "verified"),
      ).toHaveLength(67);
      expect(current?.assets[0]?.status).toBe("source_unavailable");
      expect(reads.size).toBe(68);
      expect([...reads.values()].every((count) => count === 1)).toBe(true);
      expect(peakReads).toBeLessThanOrEqual(4);
      expect(peakBytes).toBeLessThanOrEqual(16 * 1024 * 1024);
      expect(session.budgetSnapshot?.().pendingBytes).toBe(0);
      expect(worker).toHaveBeenCalledTimes(19);
    } finally {
      worker.mockRestore();
      session.dispose();
      vi.useRealTimers();
    }
  });

  it("does not re-admit rejected extensionless fonts on repeated observer snapshots", async () => {
    vi.useFakeTimers();
    const origin = "https://example.test";
    const generation = "f".repeat(32);
    const identity = {
      frameId: 0,
      documentId: "font-rejection-loop",
      result: { generation, href: activeUrl },
    };
    Object.assign(chrome, {
      storage: {
        session: {
          get: vi.fn(async () => ({ [detectionKey(42)]: origin })),
        },
      },
    });
    Object.assign(chrome.tabs, {
      query: vi.fn(async () => [{ id: 42, url: activeUrl, windowId: 7 }]),
    });
    const fonts = Array.from({ length: 8 }, (_, index) => ({
      url: `https://fonts.gstatic.com/font?kit=bad-${index}`,
      source: "dom",
      fontEvidence: true,
      observedSize: 1200,
    }));
    const image = {
      url: `${origin}/image.png`,
      source: "dom",
      observedSize: 128,
    };
    const snapshot = (urls: unknown[]) => [
      {
        ...identity,
        result: { ...identity.result, origin, urls },
      },
    ];
    executeMock.mockResolvedValueOnce(snapshot([...fonts, image]));
    let current: PopupInspectionState | undefined;
    const session = createPopupSession((state) => {
      current = state;
    });
    const reads = new Map<string, number>();
    const worker = vi.spyOn(assetWorker, "run");
    try {
      await session.inspect(true);
      expect(current?.assets).toHaveLength(9);
      const imageId = current?.assets.find((a) => a.category === "image")?.id;
      const rejectedIds =
        current?.assets.filter((a) => a.category === "font").map((a) => a.id) ??
        [];
      executeMock.mockImplementation(async ({ args }: { args: unknown[] }) => {
        if (args[0] === origin && args.length === 1) return [identity];
        if (args[0] === origin && args.length === 2)
          return snapshot([...fonts, image]);
        const url = String(args[0]);
        reads.set(url, (reads.get(url) ?? 0) + 1);
        if (fonts.some((item) => item.url === url))
          return [
            {
              result: {
                failed: true,
                reason: "mime",
                mime: "text/html",
                status: 200,
              },
            },
          ];
        if (url === image.url)
          return [{ result: { mime: "image/png", body: PNG_16X16 } }];
        throw new Error("Unexpected read");
      });
      await vi.advanceTimersByTimeAsync(1000);
      expect(current?.assets).toHaveLength(1);
      expect(current?.assets[0]?.id).toBe(imageId);
      expect(current?.assets[0]?.status).toBe("ready");
      await vi.advanceTimersByTimeAsync(8000);
      expect(current?.assets).toHaveLength(1);
      expect(current?.assets[0]?.id).toBe(imageId);
      expect(reads.size).toBe(9);
      expect([...reads.values()].every((count) => count === 1)).toBe(true);
      expect(
        rejectedIds.every(
          (id) => session.verificationProgress?.get(id) === undefined,
        ),
      ).toBe(true);
      expect(worker).not.toHaveBeenCalled();
      expect(session.budgetSnapshot?.().pendingBytes).toBe(0);
      // Explicit rescan resets rejection evidence.
      executeMock.mockResolvedValueOnce(snapshot([...fonts, image]));
      await session.inspect(true);
      expect(current?.assets).toHaveLength(9);
    } finally {
      worker.mockRestore();
      session.dispose();
      vi.useRealTimers();
    }
  });

  it("uses the observed page reader immediately without sending bridge messages", async () => {
    const url = "https://example.test/observed.png";
    const sendMessage = vi.fn(() => new Promise(() => {}));
    Object.assign(chrome, { runtime: { sendMessage } });
    executeMock
      .mockResolvedValueOnce([
        {
          documentId: "quick-doc",
          result: {
            origin: "https://example.test",
            timeOrigin: 1700000000000,
            urls: [{ url, source: "dom" }],
          },
        },
      ])
      .mockResolvedValueOnce([
        { result: { mime: "image/png", body: PNG_16X16 } },
      ]);
    let state: PopupInspectionState | undefined;
    const session = createPopupSession((next) => {
      state = next;
    });
    try {
      await session.inspect(true);
      const image = state?.assets[0];
      if (!image) throw new Error("Missing observed image");
      expect(image.sources).toEqual(["dom"]);
      expect((await session.read(image)).type).toBe("image/png");
      expect(executeMock).toHaveBeenLastCalledWith(
        expect.objectContaining({
          target: { tabId: 42, documentIds: ["quick-doc"] },
          args: [url, 5 * 1024 * 1024, "https://example.test", true],
        }),
      );
      expect(sendMessage).not.toHaveBeenCalled();
      expect(state?.assets[0]?.acquisition).toEqual([
        expect.objectContaining({
          strategy: "page_cors",
          outcome: "available",
        }),
      ]);
    } finally {
      session.dispose();
    }
  });

  it("retains declared candidates until a verified read or page load", async () => {
    vi.useFakeTimers();
    const url = "https://example.test/full.png";
    const candidate = { url, source: "dom", declaredImage: { width: 2400 } };
    executeMock.mockResolvedValueOnce([
      {
        result: {
          urls: [
            candidate,
            {
              url: "https://example.test/not-image.mp4",
              source: "dom",
              declaredImage: {},
            },
          ],
        },
      },
    ]);
    let state: PopupInspectionState | undefined;
    const session = createPopupSession((next) => {
      state = next;
    });
    try {
      await session.inspect(true);
      expect(state?.assets).toHaveLength(1);
      const asset = state?.assets[0];
      if (!asset) throw new Error("missing declared image");
      expect(asset.declaredImage).toEqual({ width: 2400 });
      expect(asset.dimensions).toBeUndefined();
      expect(assetTrust(asset)).toBe("unverified");
      await expect(session.readThumbnail(asset)).rejects.toThrow("unavailable");
      expect(executeMock).toHaveBeenCalledOnce();
      executeMock.mockResolvedValueOnce([
        {
          result: {
            origin: "https://example.test",
            urls: [
              { url, source: "dom", dimensions: { width: 800, height: 400 } },
            ],
          },
        },
      ]);
      await vi.advanceTimersByTimeAsync(2000);
      expect(state?.assets[0]?.id).toBe(asset.id);
      expect(state?.assets[0]?.declaredImage).toBeUndefined();
      expect(state?.assets[0]?.dimensions).toEqual({ width: 800, height: 400 });
      // A context-only update must refresh semantic classification even when
      // the observed image ID, dimensions and sources have not changed.
      executeMock.mockResolvedValueOnce([
        {
          result: {
            origin: "https://example.test",
            urls: [
              {
                url,
                source: "dom",
                dimensions: { width: 800, height: 400 },
                domContext: { alt: "Normal Map" },
              },
            ],
          },
        },
      ]);
      await vi.advanceTimersByTimeAsync(2000);
      expect(state?.assets[0]?.id).toBe(asset.id);
      expect(state?.assets[0]?.semantic?.textureMapType).toBe("normal");
      expect(state?.assets[0]?.semantic?.isTexture).toBe(true);
    } finally {
      session.dispose();
      vi.useRealTimers();
    }
  });

  it("verifies a visible declared CDN image and reuses the acquired bytes", async () => {
    let state: PopupInspectionState | undefined;
    const url = "https://cdn.test/120px-Wikibooks-logo.svg.png";
    executeMock.mockResolvedValueOnce([
      {
        result: {
          urls: [{ url, source: "dom", declaredImage: { density: 2 } }],
        },
      },
    ]);
    const session = createPopupSession((next) => {
      state = next;
    });
    try {
      await session.inspect(true);
      const asset = state?.assets[0];
      if (!asset) throw new Error("missing responsive candidate");
      expect(asset.declaredImage).toEqual({ density: 2 });
      expect(asset.dimensions).toBeUndefined();
      expect(assetTrust(asset)).toBe("unverified");
      executeMock.mockResolvedValueOnce([
        { result: { mime: "image/png", body: PNG_16X16 } },
      ]);
      await session.verifyPreview(asset);
      expect(state?.assets[0]).toMatchObject({
        id: asset.id,
        format: "png",
        status: "ready",
        formatConfidence: "confirmed",
        dimensions: { width: 16, height: 16 },
      });
      expect(state?.assets[0]?.declaredImage).toBeUndefined();
      expect(assetTrust(state?.assets[0] ?? asset)).toBe("verified");
      expect((await session.readThumbnail(asset)).type).toBe("image/png");
      await session.verifyPreview(asset);
      expect(executeMock).toHaveBeenCalledTimes(2);
    } finally {
      session.dispose();
    }
  });

  it("does not retry rejected declared candidates automatically", async () => {
    let state: PopupInspectionState | undefined;
    executeMock.mockResolvedValueOnce([
      {
        result: {
          urls: [
            {
              url: "https://example.test/large.png",
              source: "dom",
              declaredImage: { width: 2400 },
            },
          ],
        },
      },
    ]);
    const session = createPopupSession((next) => {
      state = next;
    });
    try {
      await session.inspect(true);
      const asset = state?.assets[0];
      if (!asset) throw new Error("missing responsive candidate");
      executeMock.mockResolvedValueOnce([
        {
          result: {
            failed: true,
            reason: "mime",
            mime: "text/html",
            status: 200,
          },
        },
      ]);
      await session.verifyPreview(asset);
      await session.verifyPreview(asset);
      expect(executeMock).toHaveBeenCalledTimes(2);
      expect(state?.assets[0]?.declaredImage).toBeDefined();
      expect(assetTrust(state?.assets[0] ?? asset)).not.toBe("verified");
    } finally {
      session.dispose();
    }
  });

  it("adds late image URLs without replacing existing asset IDs", async () => {
    vi.useFakeTimers();
    let current: PopupInspectionState | undefined;
    const url = "https://example.test/first.png";
    executeMock.mockResolvedValueOnce([
      { result: { urls: [{ url, source: "dom" }] } },
    ]);
    const session = createPopupSession((next) => {
      current = next;
    });
    try {
      await session.inspect(true);
      const first = current?.assets[0];
      const update = {
        origin: "https://example.test",
        urls: [
          { url, source: "dom", observedSize: 2048 },
          { url: "https://example.test/late.gif", source: "dom" },
        ],
      };
      executeMock.mockResolvedValueOnce([{ result: update }]);
      await vi.advanceTimersByTimeAsync(2000);
      expect(current?.assets.map((asset) => asset.name)).toEqual([
        "first.png",
        "late.gif",
      ]);
      expect(current?.assets[0]?.id).toBe(first?.id);
      expect(current?.assets[0]?.observedSize).toBe(2048);
      const late = current?.assets[1];
      if (!late) throw new Error("missing late image");
      expect(session.previewSource(late)).toBe(update.urls[1]?.url);
      executeMock.mockResolvedValueOnce([{ result: update }]);
      await vi.advanceTimersByTimeAsync(2000);
      expect(current?.assets).toHaveLength(2);
      expect(current?.assets[1]?.id).toBe(late.id);
    } finally {
      session.dispose();
      vi.useRealTimers();
    }
  });

  it("excludes external 1x1 pixels without excluding same-origin textures or extensionless images", async () => {
    let current: PopupInspectionState | undefined;
    executeMock.mockResolvedValueOnce([
      {
        result: {
          urls: [
            {
              url: "https://ads.test/cookie",
              source: "dom",
              dimensions: { width: 1, height: 1 },
            },
            {
              url: "https://example.test/texture.png",
              source: "dom",
              dimensions: { width: 1, height: 1 },
            },
            {
              url: "https://cdn.test/image",
              source: "dom",
              dimensions: { width: 16, height: 16 },
            },
            { url: "https://cdn.test/unknown", source: "dom" },
            { url: "https://ads.test/pbs", source: "dom" },
          ],
        },
      },
    ]);
    const session = createPopupSession((next) => {
      current = next;
    });
    try {
      await session.inspect(true);
      expect(current?.assets.map((asset) => asset.name)).toEqual([
        "texture.png",
        "image",
      ]);
      expect(current?.assets.map((asset) => asset.id)).toEqual([1, 2]);
      expect(executeMock).toHaveBeenCalledOnce();
      const unknown = current?.assets[1];
      if (!unknown) throw new Error("missing unknown image");
      session.reportDimensions(unknown.id, 1, 1);
      expect(current?.assets).toHaveLength(1);
      expect(session.previewSource(unknown)).toBeNull();
      expect(session.canDownloadOriginal(unknown)).toBe(false);
      await session.verifyPreview(unknown);
      expect(executeMock).toHaveBeenCalledOnce();
    } finally {
      session.dispose();
    }
  });

  it("removes a previously discovered pixel on observer updates and does not re-add it from timing history", async () => {
    vi.useFakeTimers();
    let current: PopupInspectionState | undefined;
    const url = "https://ads.test/pbs";
    const item = { url, source: "dom", observedSize: 68 };
    executeMock.mockResolvedValueOnce([{ result: { urls: [item] } }]);
    const session = createPopupSession((next) => {
      current = next;
    });
    try {
      await session.inspect(true);
      expect(current?.assets).toHaveLength(1);
      executeMock.mockResolvedValueOnce([
        {
          result: {
            origin: "https://example.test",
            suppressedImageUrls: [url],
            urls: [item],
          },
        },
      ]);
      await vi.advanceTimersByTimeAsync(2000);
      expect(current?.assets).toHaveLength(0);
      executeMock.mockResolvedValueOnce([
        {
          result: { origin: "https://example.test", urls: [item] },
        },
      ]);
      await vi.advanceTimersByTimeAsync(2000);
      expect(current?.assets).toHaveLength(0);
    } finally {
      session.dispose();
      vi.useRealTimers();
    }
  });

  it("admits an initially unsupported external reference only after passive evidence arrives", async () => {
    vi.useFakeTimers();
    let current: PopupInspectionState | undefined;
    const url = "https://cdn.test/cookie";
    const unresolved = { url, source: "dom" };
    executeMock.mockResolvedValueOnce([{ result: { urls: [unresolved] } }]);
    const session = createPopupSession((next) => {
      current = next;
    });
    try {
      await session.inspect(true);
      expect(current?.assets).toHaveLength(0);
      executeMock.mockResolvedValueOnce([
        {
          result: {
            origin: "https://example.test",
            urls: [
              {
                ...unresolved,
                dimensions: { width: 32, height: 32 },
              },
            ],
          },
        },
      ]);
      await vi.advanceTimersByTimeAsync(2000);
      expect(current?.assets).toHaveLength(1);
      expect(current?.assets[0]).toMatchObject({
        id: 1,
        name: "cookie",
        dimensions: { width: 32, height: 32 },
      });
      expect(executeMock).toHaveBeenCalledTimes(2);
    } finally {
      session.dispose();
      vi.useRealTimers();
    }
  });

  it("never registers the HTML navigation URL as an asset", async () => {
    let current: PopupInspectionState | undefined;
    const href = "https://example.test/results?search_query=fixture";
    executeMock.mockResolvedValueOnce([
      {
        result: {
          href,
          documentMime: "text/html",
          urls: [
            { url: `${href}#image`, source: "dom" },
            { url: "https://example.test/image.png", source: "dom" },
          ],
        },
      },
    ]);
    const session = createPopupSession((next) => {
      current = next;
    });
    try {
      await session.inspect(true);
      expect(current?.assets.map((asset) => asset.name)).toEqual(["image.png"]);
      expect(current?.assets[0]?.id).toBe(1);
      expect(executeMock).toHaveBeenCalledOnce();
    } finally {
      session.dispose();
    }
  });

  it("removes an unknown same-origin reference when its response is HTML", async () => {
    let current: PopupInspectionState | undefined;
    const url = "https://example.test/results";
    executeMock.mockResolvedValueOnce([
      { result: { urls: [{ url, source: "dom" }] } },
    ]);
    const session = createPopupSession((next) => {
      current = next;
    });
    try {
      await session.inspect(true);
      const asset = current?.assets[0];
      if (!asset) throw new Error("missing asset");
      executeMock.mockResolvedValueOnce([
        {
          result: {
            failed: true,
            reason: "mime",
            mime: "text/html",
            status: 200,
          },
        },
      ]);
      await expect(session.read(asset)).rejects.toThrow();
      expect(current?.assets).toHaveLength(0);
      expect(session.canDownloadOriginal(asset)).toBe(false);
    } finally {
      session.dispose();
    }
  });

  it("recognizes HTTP/HTTPS pages and rejects restricted schemes", () => {
    expect(isInspectableTabUrl("https://example.test/a")).toEqual({
      supported: true,
      host: "example.test",
      origin: "https://example.test",
    });
    expect(isInspectableTabUrl("chrome://extensions").supported).toBe(false);
    expect(isInspectableTabUrl(undefined).supported).toBe(false);
  });

  it("discovers same-origin, cross-origin, data, and inline SVG assets and cleans up on navigation", async () => {
    let current: PopupInspectionState | undefined;
    executeMock.mockResolvedValueOnce([
      {
        result: {
          urls: [
            {
              url: "https://example.test/logo.png",
              source: "dom",
              dimensions: { width: 64, height: 32 },
            },
            {
              url: "https://cdn.other.test/remote.png",
              source: "background",
            },
            {
              url: `data:image/png;base64,${PNG_1X1}`,
              source: "dom",
            },
          ],
          svgs: [
            SVG,
            '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
          ],
        },
      },
    ]);

    const session = createPopupSession((next) => {
      current = next;
    });
    await session.inspect();

    expect(current?.supported).toBe(true);
    expect(current?.scanned).toBe(true);
    expect(current?.host).toBe("example.test");
    expect(current?.assets).toHaveLength(5);

    const sameOrigin = current?.assets.find((a) => a.name === "logo.png");
    const crossOrigin = current?.assets.find((a) => a.name === "remote.png");
    const dataAsset = current?.assets.find((a) => a.sources.includes("data"));
    const readyInlineSvg = current?.assets.find(
      (a) => a.sources.includes("inline") && a.status === "ready",
    );
    const restrictedInlineSvg = current?.assets.find(
      (a) => a.sources.includes("inline") && a.status === "export_restricted",
    );

    expect(sameOrigin?.readable).toBe(true);
    expect(sameOrigin?.dimensions).toEqual({ width: 64, height: 32 });
    expect(crossOrigin?.readable).toBe(false);
    expect(dataAsset?.readable).toBe(true);
    expect(readyInlineSvg?.format).toBe("svg");
    expect(restrictedInlineSvg?.readable).toBe(false);

    if (!sameOrigin || !crossOrigin || !dataAsset) {
      throw new Error("missing expected assets");
    }
    await expect(session.read(crossOrigin)).rejects.toThrow("unavailable");

    const dataBlob = await session.read(dataAsset);
    expect(dataBlob.type).toBe("image/png");

    executeMock.mockResolvedValueOnce([
      { result: { mime: "image/png", body: PNG_1X1 } },
    ]);
    const sameBlob = await session.read(sameOrigin);
    expect(sameBlob.type).toBe("image/png");

    for (const fn of tabUpdatedListeners) {
      fn(42, { status: "loading" });
    }
    expect(current?.assets).toHaveLength(0);
    expect(current?.scanned).toBe(false);

    session.dispose();
    expect(tabUpdatedListeners.size).toBe(0);
    expect(tabRemovedListeners.size).toBe(0);
  });

  it("keeps extensionless and text/plain SVG images and resolves their real format, filename, and size", async () => {
    let current: PopupInspectionState | undefined;
    executeMock.mockResolvedValueOnce([
      {
        result: {
          urls: [
            { url: "https://example.test/api/image/123", source: "dom" },
            { url: "https://example.test/assets/wood.svg?v=2", source: "dom" },
          ],
          svgs: [],
        },
      },
    ]);
    const session = createPopupSession((next) => {
      current = next;
    });
    await session.inspect();
    const extless = current?.assets[0];
    const wood = current?.assets[1];
    expect(extless?.format).toBe("unknown");
    expect(wood?.name).toBe("wood.svg");
    if (!extless || !wood) throw new Error("missing assets");

    executeMock.mockResolvedValueOnce([
      { result: { mime: "image/png", body: PNG_1X1 } },
    ]);
    await session.read(extless);
    expect(current?.assets[0]).toMatchObject({
      format: "png",
      formatConfidence: "confirmed",
      name: "123.png",
      size: expect.any(Number),
    });

    executeMock.mockResolvedValueOnce([
      {
        result: {
          mime: "text/plain; charset=utf-8",
          body: Buffer.from(
            `\uFEFF<?xml version="1.0"?>${SVG}`,
            "utf8",
          ).toString("base64"),
        },
      },
    ]);
    const woodBlob = await session.read(wood);
    expect(woodBlob.type).toBe("image/svg+xml");
    expect(current?.assets[1]?.name).toBe("wood.svg");
    session.dispose();
  });

  it("reuses explicitly read DOM SVG bytes for thumbnails without fetching them again", async () => {
    let current: PopupInspectionState | undefined;
    const url = "https://example.test/assets/gold.svg";
    executeMock.mockResolvedValueOnce([
      { result: { urls: [{ url, source: "dom" }], svgs: [] } },
    ]);
    const session = createPopupSession((next) => {
      current = next;
    });
    await session.inspect(true);
    const asset = current?.assets[0];
    if (!asset) throw new Error("missing asset");

    expect(session.previewSource(asset)).toBe(url);
    expect(session.hasCachedSvg(asset)).toBe(false);
    await expect(session.readThumbnail(asset)).rejects.toThrow("unavailable");
    expect(executeMock).toHaveBeenCalledTimes(1);

    executeMock.mockResolvedValueOnce([
      {
        result: {
          mime: "image/svg+xml",
          body: Buffer.from(SVG).toString("base64"),
        },
      },
    ]);
    const blob = await session.read(asset);
    expect(session.hasCachedSvg(asset)).toBe(true);
    expect(current?.assets[0]?.size).toBe(blob.size);
    expect(await session.readThumbnail(asset)).toBe(blob);
    expect(executeMock).toHaveBeenCalledTimes(2);

    session.clear();
    expect(session.hasCachedSvg(asset)).toBe(false);
    await expect(session.readThumbnail(asset)).rejects.toThrow("unavailable");
    session.dispose();
  });

  it("verifies visible images even when their sizes are already known", async () => {
    let current: PopupInspectionState | undefined;
    const url = "https://example.test/assets/gold.svg";
    executeMock.mockResolvedValueOnce([
      {
        result: {
          urls: [
            { url, source: "dom" },
            {
              url: "https://example.test/known.png",
              source: "dom",
              observedSize: 128,
            },
          ],
          svgs: [],
        },
      },
    ]);
    const session = createPopupSession((next) => {
      current = next;
    });
    await session.inspect(true);
    const [unknown, known] = current?.assets ?? [];
    if (!unknown || !known) throw new Error("missing assets");
    expect(known.observedSize).toBe(128);
    executeMock.mockResolvedValueOnce([
      { result: { mime: "image/png", body: PNG_1X1 } },
    ]);
    const checking = session.verifyPreview(known);
    expect(current?.assets[1]?.status).toBe("loading");
    await checking;
    expect(current?.assets[1]?.status).toBe("ready");
    expect(current?.assets[1]?.formatConfidence).toBe("confirmed");
    expect(executeMock).toHaveBeenCalledTimes(2);
    await session.verifyPreview(known);
    expect(executeMock).toHaveBeenCalledTimes(2);
    executeMock.mockResolvedValueOnce([
      {
        result: {
          mime: "image/svg+xml",
          body: Buffer.from(SVG).toString("base64"),
        },
      },
    ]);
    await session.verifyPreview(unknown);
    expect(current?.assets[0]?.size).toBeGreaterThan(0);
    expect(session.hasCachedSvg(unknown)).toBe(true);
    await session.verifyPreview(unknown);
    await session.read(unknown);
    expect(executeMock).toHaveBeenCalledTimes(3);
    session.clear();
    await session.verifyPreview(unknown);
    expect(executeMock).toHaveBeenCalledTimes(3);
    session.dispose();
  });

  it("verifies beyond twenty visible images without repeating reads", async () => {
    let current: PopupInspectionState | undefined;
    executeMock.mockResolvedValueOnce([
      {
        result: {
          urls: Array.from({ length: 25 }, (_, i) => ({
            url: `https://example.test/image-${i}.png`,
            source: "dom",
          })),
        },
      },
    ]);
    const session = createPopupSession((next) => {
      current = next;
    });
    try {
      await session.inspect(true);
      const images = current?.assets ?? [];
      expect(images).toHaveLength(25);
      executeMock.mockResolvedValue([
        { result: { mime: "image/png", body: PNG_1X1 } },
      ]);
      for (let i = 0; i < images.length; i += 2) {
        await Promise.all(
          images.slice(i, i + 2).map((image) => session.verifyPreview(image)),
        );
      }
      expect(current?.assets.every((asset) => asset.status === "ready")).toBe(
        true,
      );
      expect(executeMock).toHaveBeenCalledTimes(26);
      for (const image of images) await session.verifyPreview(image);
      expect(executeMock).toHaveBeenCalledTimes(26);
    } finally {
      session.dispose();
    }
  });

  it("retains observed byte size after a rejected image signature", async () => {
    let current: PopupInspectionState | undefined;
    executeMock.mockResolvedValueOnce([
      {
        result: {
          urls: [{ url: "https://example.test/image.jpg", source: "dom" }],
        },
      },
    ]);
    const session = createPopupSession((next) => {
      current = next;
    });
    try {
      await session.inspect(true);
      const image = current?.assets[0];
      if (!image) throw new Error("missing image");
      executeMock.mockResolvedValueOnce([
        {
          result: {
            mime: "image/jpeg",
            status: 200,
            size: atob(PNG_1X1).length,
            body: PNG_1X1,
          },
        },
      ]);
      await session.verifyPreview(image);
      expect(current?.assets[0]?.observedSize).toBe(atob(PNG_1X1).length);
      expect(current?.assets[0]?.size).toBeNull();
      expect(current?.assets[0]?.diagnostic?.reason).toBe("signature_mismatch");
    } finally {
      session.dispose();
    }
  });

  it("reports checking during explicit reads used by batch downloads", async () => {
    let current: PopupInspectionState | undefined;
    executeMock.mockResolvedValueOnce([
      {
        result: {
          urls: [{ url: "https://example.test/image.png", source: "dom" }],
        },
      },
    ]);
    const session = createPopupSession((next) => {
      current = next;
    });
    try {
      await session.inspect(true);
      const asset = current?.assets[0];
      if (!asset) throw new Error("missing asset");
      executeMock.mockResolvedValueOnce([
        { result: { mime: "image/png", body: PNG_1X1 } },
      ]);
      const read = session.read(asset);
      expect(current?.assets[0]?.status).toBe("loading");
      await read;
      expect(current?.assets[0]?.status).toBe("ready");
    } finally {
      session.dispose();
    }
  });

  it("does not repeat blocked preview size reads or hide the native URL", async () => {
    let current: PopupInspectionState | undefined;
    const url = "https://example.test/blocked.png";
    executeMock.mockResolvedValueOnce([
      { result: { urls: [{ url, source: "dom" }], svgs: [] } },
    ]);
    const session = createPopupSession((next) => {
      current = next;
    });
    await session.inspect(true);
    const asset = current?.assets[0];
    if (!asset) throw new Error("missing asset");
    executeMock.mockResolvedValueOnce([
      { result: { failed: true, reason: "fetch_failed_or_blocked" } },
    ]);
    await session.verifyPreview(asset);
    await session.verifyPreview(asset);
    expect(current?.assets[0]?.size).toBeNull();
    expect(current?.assets[0]?.status).toBe("source_unavailable");
    expect(session.previewSource(asset)).toBe(url);
    expect(executeMock).toHaveBeenCalledTimes(2);
    session.dispose();
  });

  it("automatically verifies a dynamic CSS background SVG without size metadata", async () => {
    let current: PopupInspectionState | undefined;
    const url = "https://example.test/load.php?image=menu";
    const svg = `<?xml version="1.0" encoding="UTF-8"?>\n${SVG}`;
    executeMock.mockResolvedValueOnce([
      {
        result: {
          urls: [
            { url, source: "background" },
            { url: "https://other.test/load.php", source: "background" },
          ],
        },
      },
    ]);
    const session = createPopupSession((next) => {
      current = next;
    });
    try {
      await session.inspect(true);
      expect(current?.assets).toHaveLength(1);
      const asset = current?.assets[0];
      if (!asset) throw new Error("missing CSS image");
      expect(asset.format).toBe("unknown");
      expect(assetTrust(asset)).toBe("unverified");
      executeMock.mockResolvedValueOnce([
        {
          result: {
            mime: "image/svg+xml",
            body: Buffer.from(svg).toString("base64"),
          },
        },
      ]);
      await session.verifyPreview(asset);
      expect(current?.assets[0]).toMatchObject({
        id: asset.id,
        name: "load.svg",
        format: "svg",
        status: "ready",
        formatConfidence: "confirmed",
      });
      expect(assetTrust(current?.assets[0] ?? asset)).toBe("verified");
      expect(await (await session.readThumbnail(asset)).text()).toBe(svg);
      expect(executeMock).toHaveBeenCalledTimes(2);
    } finally {
      session.dispose();
    }
  });

  it("enriches unknown HTTP images only when observed evidence warrants a read", async () => {
    let current: PopupInspectionState | undefined;
    const pixel = "https://cdn.other.test/sync.php";
    const image = "https://example.test/image.php?id=1";
    const late = "https://cdn.other.test/late.php";
    executeMock.mockResolvedValueOnce([
      {
        result: {
          urls: [
            { url: pixel, source: "dom", dimensions: { width: 1, height: 1 } },
            {
              url: image,
              source: "dom",
              dimensions: { width: 128, height: 128 },
            },
            { url: late, source: "dom" },
          ],
          svgs: [],
        },
      },
    ]);
    const session = createPopupSession((next) => {
      current = next;
    });
    await session.inspect(true);
    const [dynamic] = current?.assets ?? [];
    expect(current?.assets).toHaveLength(1);
    if (!dynamic) throw new Error("missing asset");
    expect(session.previewSource(dynamic)).not.toBe(pixel);
    expect(session.previewSource(dynamic)).toBe(image);
    expect(session.canDownloadOriginal(dynamic)).toBe(true);
    expect(executeMock).toHaveBeenCalledTimes(1);
    executeMock.mockResolvedValueOnce([
      { result: { mime: "image/png", body: PNG_1X1 } },
    ]);
    await session.verifyPreview(dynamic);
    expect(current?.assets[0]?.format).toBe("png");
    expect(assetTrust(current?.assets[0] ?? dynamic)).toBe("verified");
    expect((await session.readThumbnail(dynamic)).type).toBe("image/png");
    expect(executeMock).toHaveBeenCalledTimes(2);
    session.dispose();
  });

  it("allows external candidates only after opt-in", async () => {
    let current: PopupInspectionState | undefined;
    executeMock.mockResolvedValueOnce([
      {
        result: {
          urls: [
            {
              url: "https://cdn.other.test/image",
              source: "dom",
              dimensions: { width: 16, height: 16 },
            },
          ],
          svgs: [],
        },
      },
    ]);
    const session = createPopupSession((next) => {
      current = next;
    });
    await session.inspect(true);
    const asset = current?.assets[0];
    expect(asset?.readable).toBe(true);
    if (!asset) throw new Error("missing asset");
    executeMock.mockResolvedValueOnce([{ result: { failed: true } }]);
    await expect(session.read(asset)).rejects.toThrow("unavailable");
    session.dispose();
  });

  it("handles unsupported pages without invoking scripting", async () => {
    activeUrl = "chrome://settings";
    let current: PopupInspectionState | undefined;
    const session = createPopupSession((next) => {
      current = next;
    });
    await session.inspect();
    expect(current?.supported).toBe(false);
    expect(executeMock).not.toHaveBeenCalled();
    session.dispose();
  });

  it("preserves distinct resource failure diagnostics", async () => {
    let current: PopupInspectionState | undefined;
    executeMock.mockResolvedValueOnce([
      {
        result: {
          urls: [
            { url: "https://cdn.other.test/wood.svg", source: "dom" },
            { url: "https://cdn.other.test/other.svg", source: "dom" },
          ],
          svgs: [],
        },
      },
    ]);
    const session = createPopupSession((next) => {
      current = next;
    });
    await session.inspect(true);
    const first = current?.assets[0];
    const second = current?.assets[1];
    if (!first || !second) throw new Error("missing assets");
    executeMock.mockResolvedValueOnce([
      { result: { failed: true, reason: "fetch_failed_or_blocked" } },
    ]);
    await expect(session.read(first)).rejects.toThrow("unavailable");
    expect(current?.assets[0]?.diagnostic?.reason).toBe(
      "fetch_failed_or_blocked",
    );
    executeMock.mockResolvedValueOnce([
      { result: { failed: true, reason: "http_status_403" } },
    ]);
    await expect(session.read(second)).rejects.toThrow("unavailable");
    expect(current?.assets[1]?.diagnostic?.reason).toBe("http_status_403");
    session.dispose();
  });

  it("uses an existing host grant without first repeating the page CORS read", async () => {
    let current: PopupInspectionState | undefined;
    const url = "https://cdn.other.test/remote.png?variant=1";
    const contains = vi.fn().mockResolvedValue(true);
    const request = vi.fn();
    Object.assign(chrome, { permissions: { contains, request } });
    vi.stubGlobal("location", { origin: "chrome-extension://test" });
    const fetch = vi.fn(
      async () =>
        new Response(Buffer.from(PNG_16X16, "base64"), {
          headers: { "Content-Type": "image/png" },
        }),
    );
    vi.stubGlobal("fetch", fetch);
    executeMock.mockResolvedValueOnce([
      {
        documentId: "doc-1",
        result: {
          origin: "https://example.test",
          urls: [{ url, source: "dom" }],
        },
      },
    ]);
    const session = createPopupSession((next) => {
      current = next;
    });
    await session.inspect(true);
    const asset = current?.assets[0];
    if (!asset) throw new Error("missing asset");
    expect((await session.read(asset)).type).toBe("image/png");
    expect(executeMock).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledExactlyOnceWith(
      url,
      expect.objectContaining({ credentials: "omit" }),
    );
    expect(contains).toHaveBeenCalledWith({
      origins: ["https://cdn.other.test/*"],
    });
    expect(request).not.toHaveBeenCalled();
    expect(session.permissionOrigin(asset)).toBeNull();
    session.dispose();
  });

  it("excludes an external pixel confirmed by acquired PNG bytes", async () => {
    let current: PopupInspectionState | undefined;
    const url = "https://cdn.other.test/pixel.png";
    executeMock.mockResolvedValueOnce([
      { result: { urls: [{ url, source: "dom" }] } },
    ]);
    const session = createPopupSession((next) => {
      current = next;
    });
    try {
      await session.inspect(true);
      const asset = current?.assets[0];
      if (!asset) throw new Error("missing candidate");
      executeMock.mockResolvedValueOnce([
        { result: { mime: "image/png", body: PNG_1X1 } },
      ]);
      await expect(session.read(asset)).rejects.toThrow("unavailable");
      expect(current?.assets).toHaveLength(0);
      expect(session.previewSource(asset)).toBeNull();
      expect(session.canDownloadOriginal(asset)).toBe(false);
      expect(session.budgetSnapshot?.().retainedBytes).toBe(0);
    } finally {
      session.dispose();
    }
  });

  it("keeps explicit raw downloads independent of CORS reads within the current document", async () => {
    let current: PopupInspectionState | undefined;
    const url = "https://cdn.other.test/wood.svg?v=1";
    const download = vi.fn(async () => 42);
    Object.assign(chrome, { downloads: { download } });
    const origin = "https://example.test";
    const identity = {
      frameId: 0,
      documentId: "download-document",
      result: { generation: "a".repeat(32), href: activeUrl },
    };
    Object.assign(chrome, {
      storage: {
        session: {
          get: vi.fn(async () => ({ [detectionKey(42)]: origin })),
          set: vi.fn(async () => {}),
        },
      },
    });
    Object.assign(chrome.tabs, {
      query: vi.fn(async () => [{ id: 42, url: activeUrl, windowId: 7 }]),
    });
    executeMock.mockResolvedValueOnce([
      {
        ...identity,
        result: {
          ...identity.result,
          origin,
          urls: [{ url, source: "dom" }],
          svgs: [],
        },
      },
    ]);
    const session = createPopupSession((next) => {
      current = next;
    });
    await session.inspect(true);
    const asset = current?.assets[0];
    if (!asset) throw new Error("missing asset");
    expect(session.previewSource(asset)).toBe(url);
    executeMock.mockResolvedValueOnce([
      { result: { failed: true, reason: "fetch_failed_or_blocked" } },
    ]);
    await expect(session.read(asset)).rejects.toThrow("unavailable");
    expect(session.previewSource(asset)).toBe(url);
    expect(session.canDownloadOriginal(asset)).toBe(true);
    executeMock.mockResolvedValueOnce([identity]);
    await expect(session.downloadOriginal(asset)).resolves.toBe(42);
    expect(download).toHaveBeenCalledWith({
      url,
      filename: "wood.svg",
      conflictAction: "uniquify",
    });
    expect(executeMock).toHaveBeenCalledTimes(3);
    executeMock.mockResolvedValueOnce([
      {
        ...identity,
        result: { ...identity.result, generation: "b".repeat(32) },
      },
    ]);
    await expect(session.downloadOriginal(asset)).rejects.toThrow(
      "unavailable",
    );
    expect(download).toHaveBeenCalledTimes(1);
    session.clear();
    expect(session.previewSource(asset)).toBeNull();
    await expect(session.downloadOriginal(asset)).rejects.toThrow(
      "unavailable",
    );
    expect(download).toHaveBeenCalledTimes(1);
    session.dispose();
  });
  it("does not adopt a different tab during an asynchronous host lookup", async () => {
    let current: PopupInspectionState | undefined;
    const session = createPopupSession((next) => {
      current = next;
    });
    await expect(session.getTabHost(43)).resolves.toEqual({
      host: "",
      supported: false,
    });
    expect(current).toBeUndefined();
    await expect(session.getTabHost(42)).resolves.toEqual({
      host: "example.test",
      supported: true,
    });
    expect(current?.host).toBe("example.test");
    session.dispose();
  });
});
