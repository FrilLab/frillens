import { JSDOM } from "jsdom";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  hasPreviewEvidence,
  needsPreviewVerification,
} from "../lib/assets/asset-trust";
import { parseDomSnapshot } from "../lib/assets/dom";
import { assertExportable, exportName } from "../lib/assets/export";
import {
  canDownloadUnverifiedImage,
  canDownloadUnverifiedOriginal,
  requestImageDownload,
  waitForDownloadCompletion,
  watchImageDownload,
} from "../lib/assets/native-download";
import { MAX_ASSET_BYTES } from "../lib/assets/resource";
import {
  processFetchedResult,
  processObservedResult,
  readAuthorizedImage,
  readDataImage,
  readObservedResource,
} from "../lib/assets/resource-reader";
import { resolveSvgExportArtifact } from "../lib/assets/svg/export";
import type { Asset } from "../types/asset";

const png =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
const target = "https://assets.example.test/asset?id=1";
const host = "https://assets.example.test/*";
const image: Asset = {
  id: 1,
  name: "unknown",
  format: "unknown",
  category: "image",
  size: null,
  sources: ["dom"],
};

afterEach(() => vi.unstubAllGlobals());

describe("asset acquisition and independent export", () => {
  it("uses CSS and bounded declared image evidence for verification", () => {
    const background: Asset = { ...image, sources: ["background"] };
    expect(hasPreviewEvidence(background)).toBe(true);
    expect(needsPreviewVerification(background)).toBe(true);
    expect(hasPreviewEvidence(image)).toBe(false);
    expect(
      hasPreviewEvidence({
        ...background,
        format: "png",
        declaredImage: { width: 2400 },
      }),
    ).toBe(true);
    expect(
      hasPreviewEvidence({ ...image, declaredImage: { width: 2400 } }),
    ).toBe(false);
    expect(
      hasPreviewEvidence({
        ...background,
        format: "png",
        declaredImage: { density: 2 },
        observedSize: MAX_ASSET_BYTES + 1,
      }),
    ).toBe(false);
  });

  it("normalizes dynamic endpoint names using the acquired format", () => {
    const svg = new Blob(["<svg/>"], { type: "image/svg+xml" });
    expect(exportName({ ...image, name: "load.php" }, svg)).toBe("load.svg");
    expect(
      exportName({ ...image, name: "load.php.svg", format: "svg" }, svg),
    ).toBe("load.svg");
    expect(exportName({ ...image, name: "render.aspx" }, svg)).toBe(
      "render.svg",
    );
    expect(
      exportName({ ...image, name: "icon.v2.svg", format: "svg" }, svg),
    ).toBe("icon.v2.svg");
  });

  it("normalizes converted image names without modifying the acquired bytes", async () => {
    const blob = new Blob([Buffer.from(png, "base64")], { type: "image/png" });
    expect(
      exportName({ ...image, name: "logo.svg.png", format: "png" }, blob),
    ).toBe("logo.png");
    expect(
      exportName({ ...image, name: "logo.svg.webp", format: "webp" }, blob),
    ).toBe("logo.png");
    expect(Buffer.from(await blob.arrayBuffer()).toString("base64")).toBe(png);
  });

  it("preserves cross-origin and query-specific discovery without guessing a format", () => {
    const first = "https://assets.example.test/file?variant=1";
    const second = "https://assets.example.test/file?variant=2";
    const result = parseDomSnapshot({
      urls: [
        { url: first, source: "dom" },
        { url: second, source: "dom" },
      ],
      media: [
        { url: "https://cdn.example.test/live.m3u8" },
        { url: "https://cdn.example.test/encrypted.mp4", status: "protected" },
        {
          url: "blob:https://example.test/f5bbf530-cf3f-4e69-ac42-ec08a780511f",
        },
      ],
    });
    expect(result.urls.map(({ url }) => url)).toEqual([first, second]);
    expect(
      result.urls.every(({ classification }) => classification === null),
    ).toBe(true);
    expect(result.media?.map(({ status }) => status)).toEqual([
      "stream_manifest",
      "protected",
      "stream_or_blob",
    ]);
  });

  it("reports redirects without following an unseen endpoint", async () => {
    vi.stubGlobal("location", { origin: "https://example.test" });
    const fetch = vi.fn(async () => new Response(null, { status: 302 }));
    vi.stubGlobal("fetch", fetch);
    const result = await readObservedResource(
      target,
      MAX_ASSET_BYTES,
      location.origin,
      true,
    );
    expect(fetch).toHaveBeenCalledExactlyOnceWith(
      target,
      expect.objectContaining({
        credentials: "omit",
        mode: "cors",
        redirect: "manual",
        referrerPolicy: "no-referrer",
      }),
    );
    expect(result).toMatchObject({
      reason: "redirect_requires_observed_destination",
    });
  });

  it("accepts missing lengths and rejects declared partial, incorrect and interrupted responses", async () => {
    const origin = "https://example.test";
    const url = `${origin}/fixture.png`;
    vi.stubGlobal("location", { origin });
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const sample = new Uint8Array([1, 2, 3]);
    fetch.mockResolvedValueOnce(new Response(sample));
    await expect(
      readObservedResource(url, 10, origin, false),
    ).resolves.toMatchObject({ size: 3, body: "AQID" });
    fetch.mockResolvedValueOnce(
      new Response(sample, { headers: { "content-length": "4" } }),
    );
    await expect(
      readObservedResource(url, 10, origin, false),
    ).resolves.toMatchObject({ failed: true });
    fetch.mockResolvedValueOnce(
      new Response(sample, { headers: { "content-range": "bytes 0-2/4" } }),
    );
    await expect(
      readObservedResource(url, 10, origin, false),
    ).resolves.toMatchObject({ failed: true });
    fetch.mockResolvedValueOnce(
      new Response(
        new ReadableStream({
          start(controller) {
            controller.error(new Error("network interrupted"));
          },
        }),
      ),
    );
    await expect(
      readObservedResource(url, 10, origin, false),
    ).resolves.toMatchObject({ failed: true });
  });

  it("classifies explicit HTTP denials and rejects unexpected MIME and mismatched signatures", () => {
    expect(() => processFetchedResult({ reason: "http_status_403" })).toThrow(
      expect.objectContaining({
        diagnostic: expect.objectContaining({
          stage: "network_acquisition",
          status: "export_restricted",
        }),
      }),
    );
    expect(() =>
      processFetchedResult({ mime: "text/html", body: png }),
    ).toThrow(
      expect.objectContaining({
        diagnostic: expect.objectContaining({ reason: "unsupported_mime" }),
      }),
    );
    expect(() =>
      processFetchedResult({ mime: "image/tiff", body: png }),
    ).toThrow(
      expect.objectContaining({
        diagnostic: expect.objectContaining({
          reason: "unsupported_image_format",
        }),
      }),
    );
    expect(() =>
      processFetchedResult({ mime: "image/jpeg", body: png }),
    ).toThrow(
      expect.objectContaining({
        diagnostic: expect.objectContaining({ reason: "signature_mismatch" }),
      }),
    );
    expect(
      processFetchedResult({ mime: "application/octet-stream", body: png }).blob
        .type,
    ).toBe("image/png");
  });

  it("rechecks a reused, exact host grant and discards a response after revocation", async () => {
    vi.stubGlobal("location", { origin: "chrome-extension://test" });
    const contains = vi
      .fn()
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(false);
    vi.stubGlobal("chrome", { permissions: { contains } });
    const fetch = vi.fn(
      async () =>
        new Response(Buffer.from(png, "base64"), {
          headers: { "Content-Type": "image/png" },
        }),
    );
    vi.stubGlobal("fetch", fetch);
    const signal = new AbortController().signal;
    await expect(
      readAuthorizedImage(target, "https://elsewhere.test/*", signal),
    ).rejects.toThrow("unavailable");
    expect(fetch).not.toHaveBeenCalled();
    await expect(readAuthorizedImage(target, host, signal)).rejects.toThrow(
      expect.objectContaining({
        diagnostic: expect.objectContaining({ reason: "permission_revoked" }),
      }),
    );
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(contains).toHaveBeenCalledTimes(2);
  });

  it("keeps raw downloads independent of missing source and gates known invalid or modified assets", async () => {
    expect(
      canDownloadUnverifiedImage({ ...image, status: "source_unavailable" }),
    ).toBe(true);
    expect(
      canDownloadUnverifiedImage({ ...image, status: "export_restricted" }),
    ).toBe(false);
    expect(
      canDownloadUnverifiedImage({
        ...image,
        diagnostic: {
          stage: "sanitization",
          status: "ready",
          reason: "sanitized:event_handler_attribute",
        },
      }),
    ).toBe(false);
    const removeListener = vi.fn();
    let notify: ((delta: chrome.downloads.DownloadDelta) => void) | undefined;
    vi.stubGlobal("chrome", {
      downloads: {
        download: vi
          .fn()
          .mockResolvedValueOnce(42)
          .mockRejectedValueOnce(new Error("Browser error")),
        onChanged: {
          addListener: (fn: typeof notify) => {
            notify = fn;
          },
          removeListener,
        },
        search: vi.fn().mockResolvedValue([]),
      },
    });
    const id = await requestImageDownload(target, image);
    const result = vi.fn();
    const stop = watchImageDownload(id, result);
    notify?.({ id: 12, state: { current: "complete" } });
    expect(result).not.toHaveBeenCalled();
    notify?.({ id, state: { current: "interrupted" } });
    expect(result).toHaveBeenCalledExactlyOnceWith("interrupted");
    stop();
    expect(removeListener).toHaveBeenCalledTimes(1);
    await expect(requestImageDownload(target, image)).rejects.toThrow(
      expect.objectContaining({
        diagnostic: expect.objectContaining({ stage: "download_initiation" }),
      }),
    );
  });

  it("waits for the requested download and handles interruption and cancellation", async () => {
    const removeListener = vi.fn();
    const cancel = vi.fn(async () => {});
    let notify: ((delta: chrome.downloads.DownloadDelta) => void) | undefined;
    const search = vi.fn().mockResolvedValue([]);
    vi.stubGlobal("chrome", {
      downloads: {
        cancel,
        search,
        onChanged: {
          addListener: (fn: typeof notify) => {
            notify = fn;
          },
          removeListener,
        },
      },
    });

    const controller = new AbortController();
    const done = vi.fn();
    const pending = waitForDownloadCompletion(42, controller.signal).then(done);
    notify?.({ id: 12, state: { current: "complete" } });
    await Promise.resolve();
    expect(done).not.toHaveBeenCalled();
    notify?.({ id: 42, state: { current: "complete" } });
    await pending;
    expect(done).toHaveBeenCalledTimes(1);
    expect(cancel).not.toHaveBeenCalled();

    const failed = waitForDownloadCompletion(43, controller.signal);
    const interrupted = expect(failed).rejects.toThrow("download_interrupted");
    notify?.({ id: 43, state: { current: "interrupted" } });
    await interrupted;

    const stopped = waitForDownloadCompletion(44, controller.signal);
    const cancelled = expect(stopped).rejects.toThrow("download_cancelled");
    controller.abort();
    await cancelled;
    expect(cancel).toHaveBeenCalledExactlyOnceWith(44);
    expect(removeListener).toHaveBeenCalledTimes(3);
  });

  it("labels sanitized Data URL exports and rejects unsanitized SVG at the final gate", async () => {
    const dom = new JSDOM();
    vi.stubGlobal("window", dom.window);
    vi.stubGlobal("document", dom.window.document);
    const source =
      '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24"><script>/* fixture */</script><rect width="24" height="24" onclick="void 0" style="fill:red;filter:url(https://example.test/image)"/></svg>';
    const { svg } = readDataImage(
      `data:image/svg+xml,${encodeURIComponent(source)}`,
    );
    expect(svg?.originalSource).toBe(source);
    expect(svg?.exportDecision.sanitization).toMatchObject({
      revalidated: true,
      removedAttributes: expect.any(Number),
      removedElements: expect.any(Number),
      cssIssues: 1,
    });
    expect(
      svg?.exportDecision.sanitization?.removedElements,
    ).toBeGreaterThanOrEqual(1);
    expect(
      svg?.exportDecision.sanitization?.removedAttributes,
    ).toBeGreaterThanOrEqual(1);
    expect(svg?.previewSource).toContain("fill:red");
    expect(svg?.previewSource).not.toMatch(/example.test|onclick|<script/i);
    if (!svg) throw new Error("Missing pipeline");
    expect((await resolveSvgExportArtifact(svg, "asset.svg")).filename).toBe(
      "asset.sanitized.svg",
    );
    await expect(
      assertExportable(new Blob([source], { type: "image/svg+xml" })),
    ).rejects.toThrow(
      expect.objectContaining({
        diagnostic: expect.objectContaining({
          reason: "svg_requires_sanitization",
        }),
      }),
    );
  });

  it("rejects ordinary media originals even when size-limited", () => {
    const video = {
      ...image,
      format: "mp4" as const,
      category: "video" as const,
      size: 60 * 1024 * 1024,
      status: "size_limit_exceeded" as const,
    };
    const url = "https://example.test/clip.mp4";
    expect(canDownloadUnverifiedOriginal(video, url)).toBe(false);
    expect(
      canDownloadUnverifiedOriginal(
        { ...video, mediaStatus: "protected" },
        url,
      ),
    ).toBe(false);
    expect(
      canDownloadUnverifiedOriginal(
        { ...video, status: "export_restricted" },
        url,
      ),
    ).toBe(false);
    expect(
      canDownloadUnverifiedOriginal(video, "https://example.test/clip.m3u8"),
    ).toBe(false);
    expect(
      canDownloadUnverifiedOriginal(video, "blob:https://example.test/id"),
    ).toBe(false);
  });

  it("rejects media MIME before reading a response body", async () => {
    const origin = "https://example.test";
    vi.stubGlobal("location", { origin });
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response("sample", {
            headers: { "content-type": "video/mp4" },
          }),
      ),
    );
    await expect(
      readObservedResource(`${origin}/image.png`, 100, origin, false),
    ).resolves.toMatchObject({ failed: true, reason: "mime" });
  });

  it("rejects media acquisition and export even with ambiguous source metadata", async () => {
    await expect(
      processObservedResult(
        { mime: "application/octet-stream", body: png },
        "avi",
      ),
    ).rejects.toThrow();
    await expect(
      assertExportable(new Blob(["sample"], { type: "video/mp4" })),
    ).rejects.toThrow("Media assets are outside the public product scope");
    await expect(
      requestImageDownload("https://example.test/clip.mp4", image),
    ).rejects.toThrow("unavailable");
  });

  it("recognizes legacy media metadata without acquiring its bytes", () => {
    const snapshot = parseDomSnapshot({
      urls: [],
      media: [
        {
          url: "https://example.test/song.mp3",
          category: "audio",
          duration: 12,
        },
        { url: "https://example.test/movie.mov", category: "video" },
      ],
    });
    expect(snapshot.media).toMatchObject([
      { format: "mp3", category: "audio", duration: 12 },
      { format: "mov", category: "video" },
    ]);
  });
});
