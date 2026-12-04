import { afterEach, describe, expect, it, vi } from "vitest";
import { parseRasterDimensions } from "../lib/assets/dimensions";
import { openAnimationFrames } from "../lib/rendering/animation-frames";
import { encodeRasterExport } from "../lib/rendering/raster-export";
import { createFixtureAssets } from "../scripts/fixtures/assets.mjs";

const images = createFixtureAssets().images;

function fixtureBytes(name: string) {
  const entry = images[name];
  if (!entry) throw new Error(`Missing fixture: ${name}`);
  return Uint8Array.from(entry[1]);
}

function fixtureBlob(name: string) {
  const entry = images[name];
  if (!entry) throw new Error(`Missing fixture: ${name}`);
  return new Blob([Uint8Array.from(entry[1])], { type: entry[0] });
}

afterEach(() => vi.unstubAllGlobals());

describe("lifecycle, cancellation, and container classification safety", () => {
  it("keeps truncated simple WebP containers unknown rather than static", () => {
    const complete = fixtureBytes("fixture.webp");
    const parsedComplete = parseRasterDimensions(complete, "webp");
    expect(parsedComplete).toMatchObject({ animated: false });

    const truncated = complete.slice(0, complete.length - 1);
    const parsedTruncated = parseRasterDimensions(truncated, "webp");
    expect(parsedTruncated).not.toBeNull();
    expect(parsedTruncated?.animated).toBeUndefined();
  });

  it("aborts raster export cleanly and releases bitmap and canvas", async () => {
    const controller = new AbortController();
    const close = vi.fn();
    let resolveDecode!: (value: {
      width: number;
      height: number;
      close: () => void;
    }) => void;
    vi.stubGlobal(
      "createImageBitmap",
      vi.fn(
        () =>
          new Promise((resolve) => {
            resolveDecode = resolve;
          }),
      ),
    );
    const canvases: { width: number; height: number }[] = [];
    class SimulatedCanvas {
      width: number;
      height: number;
      getContext = () => ({ drawImage: vi.fn(), fillRect: vi.fn() });
      convertToBlob = vi.fn();
      constructor(width: number, height: number) {
        this.width = width;
        this.height = height;
        canvases.push(this);
      }
    }
    vi.stubGlobal("OffscreenCanvas", SimulatedCanvas);

    const pending = encodeRasterExport(
      fixtureBlob("fixture.png"),
      { width: 12, height: 8 },
      { width: 12, height: 8 },
      "png",
      1,
      controller.signal,
    );

    // Wait a tick for createImageBitmap to be invoked, then abort before decode settles.
    await new Promise((resolve) => setTimeout(resolve, 10));
    controller.abort();
    resolveDecode({ width: 12, height: 8, close });

    await expect(pending).rejects.toThrow();
    expect(close).toHaveBeenCalled();
    expect(canvases[0]).toMatchObject({ width: 0, height: 0 });
  });

  it("closes ImageDecoder when animation initialization is aborted", async () => {
    const controller = new AbortController();
    const close = vi.fn();
    let resolveReady!: () => void;
    class SimulatedDecoder {
      static isTypeSupported = vi.fn().mockResolvedValue(true);
      tracks = {
        ready: new Promise<void>((resolve) => {
          resolveReady = resolve;
        }),
        selectedTrack: { animated: true, frameCount: 2 },
      };
      close = close;
      decode = vi.fn();
    }
    vi.stubGlobal("ImageDecoder", SimulatedDecoder);

    const pending = openAnimationFrames(
      fixtureBlob("animated.apng"),
      controller.signal,
    );
    await new Promise((resolve) => setTimeout(resolve, 10));
    controller.abort();
    resolveReady();

    await expect(pending).rejects.toThrow();
    expect(close).toHaveBeenCalled();
  });
});
