import type { Asset, FontFormat } from "../../types/asset";
import { assetTrust } from "./asset-trust";
import { inspectFontBlob, isFontFormat } from "./font";
import { canReadAsset, MAX_ASSET_BYTES, MAX_ASSETS } from "./resource";

export const MAX_AUTO_FONT_THUMBNAIL_BYTES = MAX_ASSET_BYTES;
const WIDTH = 192;
const HEIGHT = 112;
const MAX_THUMBNAIL_CHARS = 128 * 1024;

/** Verification and rasterization have separate admission limits.
 * Missing size is allowed only for an explicitly bounded page-observed read,
 * never for automatic acquisition of an unknown-size HAR body.
 */
export function canAutoVerifyFont(
  asset: Asset,
  allowUnknownSize = false,
): boolean {
  const size = asset.size ?? asset.observedSize;
  return (
    asset.category === "font" &&
    isFontFormat(asset.format) &&
    canReadAsset(asset) &&
    assetTrust(asset) !== "unsafe" &&
    !asset.diagnostic &&
    (asset.status === undefined ||
      asset.status === "loading" ||
      asset.status === "ready") &&
    (size === undefined || size === null
      ? allowUnknownSize && asset.sources.includes("dom")
      : Number.isSafeInteger(size) && size > 0 && size <= MAX_ASSET_BYTES)
  );
}

export function canAutoPreviewFont(asset: Asset): boolean {
  const size = asset.size ?? asset.observedSize;
  return (
    canAutoVerifyFont(asset) &&
    typeof size === "number" &&
    size <= MAX_AUTO_FONT_THUMBNAIL_BYTES
  );
}

/** Choose only glyphs reported by the validated font's cmap. */
export function fontThumbnailSample(coverage: string): string {
  const known = new Set(coverage);
  if (known.has("A") && known.has("a")) return "Aa";
  const preferred = [..."AZaz09éΩЖあア漢한글"].filter((character) =>
    known.has(character),
  );
  return (preferred.length ? preferred : [...known]).slice(0, 4).join("");
}

type Job = (signal: AbortSignal) => Promise<void>;

/** One view-owned lane. Active cancellation does not release the slot
 * until the underlying bounded reader actually settles.
 */
export function createFontThumbnailQueue() {
  const pending: { job: Job; controller: AbortController }[] = [];
  let running = false;

  function pump() {
    if (running) return;
    const next = pending.shift();
    if (!next) return;
    running = true;
    void Promise.resolve()
      .then(() => {
        if (!next.controller.signal.aborted)
          return next.job(next.controller.signal);
      })
      .catch(() => {})
      .finally(() => {
        running = false;
        pump();
      });
  }

  return {
    enqueue(job: Job) {
      if (pending.length >= MAX_ASSETS) return () => {};
      const controller = new AbortController();
      const entry = { job, controller };
      pending.push(entry);
      pump();
      return () => {
        controller.abort();
        const index = pending.indexOf(entry);
        if (index >= 0) pending.splice(index, 1);
      };
    },
  };
}

// Exact validated Blob identity, never a URL or untrusted font family.
const thumbnails = new WeakMap<Blob, { format: FontFormat; src: string }>();

async function rasterize(
  blob: Blob,
  sample: string,
  signal: AbortSignal,
): Promise<string> {
  signal.throwIfAborted();
  const frame = document.createElement("iframe");
  frame.hidden = true;
  frame.setAttribute("sandbox", "allow-same-origin");
  frame.srcdoc = '<!doctype html><meta charset="utf-8"><body></body>';
  let disposed = false;
  const loaded: { face?: FontFace; fonts?: FontFaceSet } = {};
  let timer: ReturnType<typeof setTimeout> | undefined;
  let abort: (() => void) | undefined;

  try {
    const deadline = new Promise<never>((_, reject) => {
      abort = () => reject(new Error("font thumbnail cancelled"));
      signal.addEventListener("abort", abort, { once: true });
      timer = setTimeout(
        () => reject(new Error("font thumbnail timeout")),
        5000,
      );
    });
    const render = async () => {
      await new Promise<void>((resolve, reject) => {
        frame.onload = () => resolve();
        frame.onerror = () => reject(new Error("font document unavailable"));
        document.body.append(frame);
      });
      if (disposed) throw new Error("font thumbnail cancelled");
      signal.throwIfAborted();
      const doc = frame.contentDocument;
      const view = doc?.defaultView as (Window & typeof globalThis) | null;
      if (!doc || !view) throw new Error("font document unavailable");
      const family = `FrillensThumb-${crypto.randomUUID()}`;
      const bytes = await blob.arrayBuffer();
      if (disposed) throw new Error("font thumbnail cancelled");
      signal.throwIfAborted();
      const candidate = new view.FontFace(family, bytes);
      await candidate.load();
      if (disposed) throw new Error("font thumbnail cancelled");
      signal.throwIfAborted();
      loaded.face = candidate;
      loaded.fonts = doc.fonts;
      loaded.fonts.add(candidate);
      const canvas = doc.createElement("canvas");
      canvas.width = WIDTH;
      canvas.height = HEIGHT;
      const ctx = canvas.getContext("2d");
      if (!ctx) throw new Error("font canvas unavailable");
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(0, 0, WIDTH, HEIGHT);
      ctx.fillStyle = "#171717";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.font = `56px "${family}"`;
      const measured = ctx.measureText(sample).width;
      if (!Number.isFinite(measured) || measured <= 0)
        throw new Error("font glyphs unavailable");
      const size = Math.max(1, Math.min(56, Math.floor((56 * 168) / measured)));
      ctx.font = `${size}px "${family}"`;
      ctx.fillText(sample, WIDTH / 2, HEIGHT / 2 - 5, 168);
      const src = canvas.toDataURL("image/png");
      if (
        !src.startsWith("data:image/png;base64,") ||
        src.length > MAX_THUMBNAIL_CHARS
      )
        throw new Error("font thumbnail limit exceeded");
      return src;
    };
    return await Promise.race([render(), deadline]);
  } finally {
    disposed = true;
    if (timer !== undefined) clearTimeout(timer);
    if (abort) signal.removeEventListener("abort", abort);
    if (loaded.face) loaded.fonts?.delete(loaded.face);
    frame.remove();
  }
}

export async function makeFontThumbnail(
  blob: Blob,
  format: FontFormat,
  signal: AbortSignal,
): Promise<string> {
  signal.throwIfAborted();
  if (blob.size <= 0 || blob.size > MAX_AUTO_FONT_THUMBNAIL_BYTES)
    throw new Error("font thumbnail limit exceeded");
  const cached = thumbnails.get(blob);
  if (cached?.format === format) return cached.src;
  const details = await inspectFontBlob(blob, format, signal);
  const sample = fontThumbnailSample(details.sampleCoverage);
  if (!sample) throw new Error("font sample unavailable");
  const src = await rasterize(blob, sample, signal);
  signal.throwIfAborted();
  thumbnails.set(blob, { format, src });
  return src;
}
