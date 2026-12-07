import { readFileSync } from "node:fs";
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

import { recordedResourceProvider } from "../lib/runtime/full-view";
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

  it("caps unknown-size CDN thumbnail reads without granting original export", async () => {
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
      await expect(
        session.renderThumbnail(model, signal, render),
      ).rejects.toThrow("body size");
      expect(executeMock).toHaveBeenLastCalledWith(
        expect.objectContaining({
          target: { tabId: 42, documentIds: ["cdn-automatic"] },
          args: [url, MAX_MODEL_BYTES, origin, true],
        }),
      );
      expect(render).not.toHaveBeenCalled();
      expect(session.budgetSnapshot?.().pendingBytes).toBe(0);
      expect(assetTrust(model)).toBe("unverified");
      expect(session.canDownloadOriginal(model)).toBe(false);
    } finally {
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
      expect(assetTrust(checked)).toBe("verified");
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

  it("classifies an extensionless recorded font without replaying its URL", async () => {
    const url = "https://cdn.test/font?id=2";
    const sendMessage = vi.fn(
      async (message: { request: { action: string } }) =>
        message.request.action === "list"
          ? [{ url, mime: "font/woff2", observedSize: 8192 }]
          : null,
    );
    Object.assign(chrome, { runtime: { sendMessage } });
    executeMock.mockResolvedValueOnce([
      {
        documentId: "font-fixture",
        result: {
          origin: "https://example.test",
          timeOrigin: 1700000000000,
          urls: [],
        },
      },
    ]);
    let current: PopupInspectionState | undefined;
    const session = createPopupSession((next) => {
      current = next;
    }, recordedResourceProvider);
    try {
      await session.inspect(true);
      expect(current?.assets[0]).toMatchObject({
        name: "font.woff2",
        category: "font",
        format: "woff2",
        observedSize: 8192,
        sources: ["network"],
      });
      const font = current?.assets[0];
      if (!font) throw new Error("missing font");
      await expect(session.read(font)).rejects.toThrow();
      expect(executeMock).toHaveBeenCalledOnce();
      expect(sendMessage).toHaveBeenLastCalledWith(
        expect.objectContaining({
          request: expect.objectContaining({ action: "read", url, font: true }),
        }),
      );
    } finally {
      session.dispose();
    }
  });

  it("reads a complete 24 MiB MP4 through the normal Quick Mode session", async () => {
    let current: PopupInspectionState | undefined;
    const sample = readFileSync(
      new URL("../scripts/fixtures/fixture.mp4", import.meta.url),
    );
    const padded = Buffer.alloc(24 * 1024 * 1024);
    sample.copy(padded);
    padded.writeUInt32BE(padded.length - sample.length, sample.length);
    padded.write("free", sample.length + 4);
    const url = "https://example.test/large.mp4";
    executeMock.mockResolvedValueOnce([
      { result: { media: [{ url, category: "video" }] } },
    ]);
    const session = createPopupSession((next) => {
      current = next;
    });
    try {
      await session.inspect();
      const asset = current?.assets[0];
      if (!asset) throw new Error("missing observed media");
      executeMock.mockResolvedValueOnce([
        {
          result: {
            mime: "video/mp4",
            body: padded.toString("base64"),
            size: padded.length,
          },
        },
      ]);
      const verified = await session.read(asset);
      expect(verified.size).toBe(padded.length);
      expect(current?.assets[0] && assetTrust(current.assets[0])).toBe(
        "verified",
      );
      expect(session.budgetSnapshot?.().pendingBytes).toBe(0);
    } finally {
      session.dispose();
    }
  });

  it("retains media IDs while adding later carousel sources", async () => {
    vi.useFakeTimers();
    let current: PopupInspectionState | undefined;
    const url = "https://example.test/first.mp4";
    executeMock.mockResolvedValueOnce([
      { result: { media: [{ url, category: "video" }] } },
    ]);
    const session = createPopupSession((next) => {
      current = next;
    });
    try {
      await session.inspect(true);
      const first = current?.assets[0];
      expect(first?.name).toBe("first.mp4");
      executeMock.mockResolvedValueOnce([
        {
          result: {
            origin: "https://example.test",
            media: [
              { url, category: "video", observedSize: 8000000 },
              { url: "https://example.test/second.mp4", category: "video" },
            ],
          },
        },
      ]);
      await vi.advanceTimersByTimeAsync(2000);
      expect(current?.assets.map((asset) => asset.name)).toEqual([
        "first.mp4",
        "second.mp4",
      ]);
      expect(current?.assets[0]?.id).toBe(first?.id);
      expect(current?.assets[0]?.observedSize).toBe(8000000);
      expect(current?.scanned).toBe(true);
      const second = current?.assets[1];
      if (!second) throw new Error("missing late media");
      executeMock.mockResolvedValueOnce([
        { result: { size: 18000000, mime: "video/mp4" } },
      ]);
      await session.probeMediaMetadata(second);
      expect(current?.assets[1]?.observedSize).toBe(18000000);
      expect(current?.assets[1]?.size).toBeNull();
    } finally {
      session.dispose();
      vi.useRealTimers();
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

  it("probes more than twenty media sizes without verifying file contents", async () => {
    let current: PopupInspectionState | undefined;
    executeMock.mockResolvedValueOnce([
      {
        result: {
          media: Array.from({ length: 25 }, (_, i) => ({
            url: `https://example.test/video-${i}.mp4`,
            category: "video",
          })),
        },
      },
    ]);
    const session = createPopupSession((next) => {
      current = next;
    });
    try {
      await session.inspect(true);
      const videos = current?.assets ?? [];
      expect(videos).toHaveLength(25);
      executeMock.mockResolvedValue([
        { result: { size: 18000000, mime: "video/mp4" } },
      ]);
      await Promise.all(
        videos.map((video) => session.probeMediaMetadata(video)),
      );
      expect(
        current?.assets.every(
          (asset) => asset.observedSize === 18000000 && asset.size === null,
        ),
      ).toBe(true);
      expect(executeMock).toHaveBeenCalledTimes(26);
      const last = videos[24];
      if (!last) throw new Error("missing last media");
      await session.probeMediaMetadata(last);
      expect(executeMock).toHaveBeenCalledTimes(26);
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

  it("prefers recorded DevTools bodies and includes network-only images", async () => {
    let current: PopupInspectionState | undefined;
    const url = "https://cdn.other.test/wood.svg?v=1";
    const network = "https://cdn.other.test/network.png";
    const timeOrigin = 1700000000000;
    const sendMessage = vi.fn(
      async (message: { request: { action: string; url?: string } }) => {
        if (message.request.action === "list") {
          return [
            { url, observedSize: 19149 },
            { url: network, observedSize: 82 },
          ];
        }
        if (message.request.url === url) {
          return {
            mime: "image/svg+xml",
            body: Buffer.from(SVG).toString("base64"),
          };
        }
        return { mime: "image/png", body: PNG_16X16 };
      },
    );
    Object.assign(chrome, { runtime: { sendMessage } });
    executeMock.mockResolvedValueOnce([
      {
        result: {
          urls: [{ url, source: "dom" }],
          svgs: [],
          origin: "https://example.test",
          timeOrigin,
        },
      },
    ]);
    const session = createPopupSession((next) => {
      current = next;
    }, recordedResourceProvider);
    await session.inspect(true);
    const wood = current?.assets.find((asset) => asset.name === "wood.svg");
    const png = current?.assets.find((asset) => asset.name === "network.png");
    if (!wood || !png) throw new Error("missing recorded candidates");
    expect(wood.sources).toEqual(["dom", "network"]);
    expect(png.sources).toEqual(["network"]);
    expect(session.sourceDetails(wood)?.url).toBe(url);
    expect(session.sourceDetails(png)?.url).toBe(network);
    expect(wood.observedSize).toBe(19149);
    expect(png.observedSize).toBe(82);
    expect(wood.size).toBeNull();
    expect(png.size).toBeNull();
    expect(sendMessage).toHaveBeenCalledTimes(1);
    expect((await session.read(wood)).type).toBe("image/svg+xml");
    expect((await session.read(png)).type).toBe("image/png");
    expect(executeMock).toHaveBeenCalledTimes(1);
    expect(session.permissionOrigin(png)).toBeNull();
    session.dispose();
  });

  it("enriches extensionless images before registering and excludes known non-assets", async () => {
    let current: PopupInspectionState | undefined;
    const image = "https://cdn.test/asset";
    const rejected = "https://cdn.test/error.png";
    const sendMessage = vi.fn(async () => [
      { url: image, mime: "image/webp", observedSize: 104857600 },
      { url: rejected, mime: "text/html", observedSize: 100 },
    ]);
    Object.assign(chrome, { runtime: { sendMessage } });
    executeMock.mockResolvedValueOnce([
      {
        result: {
          origin: "https://example.test",
          timeOrigin: 1700000000000,
          urls: [
            { url: image, source: "dom" },
            { url: rejected, source: "dom" },
          ],
        },
      },
    ]);
    const session = createPopupSession((next) => {
      current = next;
    }, recordedResourceProvider);
    try {
      await session.inspect(true);
      expect(current?.assets).toHaveLength(1);
      expect(current?.assets[0]).toMatchObject({
        id: 1,
        name: "asset.webp",
        format: "webp",
        size: null,
        observedSize: 104857600,
      });
      const asset = current?.assets[0];
      if (!asset) throw new Error("missing asset");
      expect(assetTrust(asset)).toBe("unverified");
      expect(executeMock).toHaveBeenCalledOnce();
      expect(sendMessage).toHaveBeenCalledOnce();
    } finally {
      session.dispose();
    }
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

  it("keeps native URL previews and raw downloads independent of CORS reads", async () => {
    let current: PopupInspectionState | undefined;
    const url = "https://cdn.other.test/wood.svg?v=1";
    const download = vi.fn(async () => 42);
    Object.assign(chrome, { downloads: { download } });
    executeMock.mockResolvedValueOnce([
      {
        result: {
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
    await expect(session.downloadOriginal(asset)).resolves.toBe(42);
    expect(download).toHaveBeenCalledWith({
      url,
      filename: "wood.svg",
      conflictAction: "uniquify",
    });
    expect(executeMock).toHaveBeenCalledTimes(2);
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
