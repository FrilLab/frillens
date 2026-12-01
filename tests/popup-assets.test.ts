import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createPopupSession,
  isInspectableTabUrl,
  type PopupInspectionState,
} from "../lib/assets/popup";

const PNG_1X1 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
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
    vi.stubGlobal(
      "DOMParser",
      class {
        parseFromString(xml: string) {
          const isScript = xml.includes("<script");
          const svgNs = "http://www.w3.org/2000/svg";
          const root = {
            localName: "svg",
            namespaceURI: svgNs,
            attributes: [
              { name: "xmlns", localName: "xmlns", value: svgNs },
              { name: "width", localName: "width", value: "8" },
              { name: "height", localName: "height", value: "8" },
            ],
          };
          const child = isScript
            ? { localName: "script", namespaceURI: svgNs, attributes: [] }
            : {
                localName: "rect",
                namespaceURI: svgNs,
                attributes: [
                  { name: "width", localName: "width", value: "8" },
                  { name: "height", localName: "height", value: "8" },
                  { name: "fill", localName: "fill", value: "#1186ce" },
                ],
              };
          return {
            documentElement: root,
            getElementsByTagName: () => [root, child],
          };
        }
      },
    );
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
            '<svg xmlns="http://www.w3.org/2000/svg"><script/></svg>',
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
    expect(current?.assets).toHaveLength(4);

    const sameOrigin = current?.assets.find((a) => a.name === "asset-logo.png");
    const crossOrigin = current?.assets.find(
      (a) => a.name === "asset-remote.png",
    );
    const dataAsset = current?.assets.find((a) => a.sources.includes("data"));
    const inlineSvg = current?.assets.find((a) => a.sources.includes("inline"));

    expect(sameOrigin?.readable).toBe(true);
    expect(sameOrigin?.dimensions).toEqual({ width: 64, height: 32 });
    expect(crossOrigin?.readable).toBe(false);
    expect(dataAsset?.readable).toBe(true);
    expect(inlineSvg?.format).toBe("svg");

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

  it("keeps extensionless images and resolves their real format and size", async () => {
    let current: PopupInspectionState | undefined;
    executeMock.mockResolvedValueOnce([
      {
        result: {
          urls: [{ url: "https://example.test/api/image/123", source: "dom" }],
          svgs: [],
        },
      },
    ]);
    const session = createPopupSession((next) => {
      current = next;
    });
    await session.inspect();
    const asset = current?.assets[0];
    expect(asset?.format).toBe("unknown");
    if (!asset) throw new Error("missing asset");
    executeMock.mockResolvedValueOnce([
      { result: { mime: "image/png", body: PNG_1X1 } },
    ]);
    await session.read(asset);
    expect(current?.assets[0]).toMatchObject({
      format: "png",
      formatConfidence: "confirmed",
      name: "asset-123.png",
      size: expect.any(Number),
    });
    session.dispose();
  });

  it("allows external candidates only after opt-in", async () => {
    let current: PopupInspectionState | undefined;
    executeMock.mockResolvedValueOnce([
      {
        result: {
          urls: [{ url: "https://cdn.other.test/image", source: "dom" }],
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
});
