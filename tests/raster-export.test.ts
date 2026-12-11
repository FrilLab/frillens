import { afterEach, describe, expect, it, vi } from "vitest";
import {
  canExportRaster,
  encodeRasterExport,
  rasterExportFilename,
  rasterExportSize,
} from "../lib/rendering/raster-export";
import { createFixtureAssets } from "../scripts/fixtures/assets.mjs";

const image = createFixtureAssets().images;
const source = { width: 12, height: 8 };
const target = { width: 6, height: 4 };
const signal = new AbortController().signal;

function fixture(name: string) {
  const entry = image[name];
  if (!entry) throw new Error(`Missing fixture: ${name}`);
  return new Blob([Uint8Array.from(entry[1])], { type: entry[0] });
}

afterEach(() => vi.unstubAllGlobals());

describe("bounded raster export", () => {
  it("limits conversion to confirmed static sources at the original size or smaller", () => {
    expect(canExportRaster("png", false, source)).toBe(true);
    expect(canExportRaster("jpeg", undefined, source)).toBe(true);
    expect(canExportRaster("webp", true, source)).toBe(false);
    expect(canExportRaster("avif", undefined, source)).toBe(false);
    expect(canExportRaster("png", false, { width: 5_000, height: 4_000 })).toBe(
      false,
    );
    expect(rasterExportSize(source, target)).toBe(true);
    expect(rasterExportSize(source, { width: 13, height: 8 })).toBe(false);
    expect(rasterExportSize(source, { width: 2.5, height: 3 })).toBe(false);
    expect(rasterExportSize(source, { width: 0, height: 0 })).toBe(false);
    expect(rasterExportFilename("../CON.png", "jpeg", target)).toBe(
      "_CON-6x4.jpg",
    );
  });

  it("rejects active animation, mismatched signatures, limits and invalid quality before native decode", async () => {
    const decode = vi.fn();
    vi.stubGlobal("createImageBitmap", decode);
    await expect(
      encodeRasterExport(
        fixture("animated.apng"),
        source,
        target,
        "png",
        0,
        signal,
      ),
    ).rejects.toThrow();
    await expect(
      encodeRasterExport(
        new Blob(["wrong"], { type: "image/png" }),
        source,
        target,
        "png",
        0,
        signal,
      ),
    ).rejects.toThrow();
    await expect(
      encodeRasterExport(
        new Blob([new Uint8Array(5 * 1024 * 1024 + 1)], { type: "image/png" }),
        source,
        target,
        "png",
        0,
        signal,
      ),
    ).rejects.toThrow();
    await expect(
      encodeRasterExport(
        fixture("fixture.png"),
        source,
        target,
        "webp",
        Number.NaN,
        signal,
      ),
    ).rejects.toThrow();
    expect(decode).not.toHaveBeenCalled();
  });

  it("rejects native MIME fallback and releases the canvas and bitmap", async () => {
    const close = vi.fn();
    const drawImage = vi.fn();
    const toBlob = vi.fn().mockResolvedValue(fixture("fixture.png"));
    vi.stubGlobal(
      "createImageBitmap",
      vi.fn().mockResolvedValue({ ...source, close }),
    );
    const canvases: SimulatedCanvas[] = [];
    class SimulatedCanvas {
      width = target.width;
      height = target.height;
      getContext = () => ({ drawImage });
      convertToBlob = toBlob;
      constructor() {
        canvases.push(this);
      }
    }
    vi.stubGlobal("OffscreenCanvas", SimulatedCanvas);
    await expect(
      encodeRasterExport(
        fixture("fixture.png"),
        source,
        target,
        "webp",
        0.6,
        signal,
      ),
    ).rejects.toThrow();
    expect(close).toHaveBeenCalledOnce();
    expect(drawImage).toHaveBeenCalledWith(expect.anything(), 0, 0, 6, 4);
    expect(toBlob).toHaveBeenCalledWith({ type: "image/webp", quality: 0.6 });
    expect(canvases[0]).toMatchObject({ width: 0, height: 0 });
  });

  it("checks large JPEG completeness at EOF rather than the header prefix", async () => {
    const jpeg = fixture("fixture.jpg");
    const comment = new Uint8Array(65537);
    comment.set([0xff, 0xfe, 0xff, 0xff]);
    const largeJpeg = new Blob(
      [jpeg.slice(0, -2), comment, comment, comment, comment, jpeg.slice(-2)],
      { type: jpeg.type },
    );
    const close = vi.fn();
    const decode = vi.fn().mockResolvedValue({ ...source, close });
    vi.stubGlobal("createImageBitmap", decode);
    const output = fixture("fixture.png");
    vi.stubGlobal(
      "OffscreenCanvas",
      class {
        getContext = () => ({ drawImage: vi.fn() });
        convertToBlob = async () => output;
      },
    );
    await expect(
      encodeRasterExport(largeJpeg, source, target, "png", 0, signal),
    ).resolves.toBe(output);
    expect(decode).toHaveBeenCalledOnce();
    expect(close).toHaveBeenCalledOnce();

    const truncated = largeJpeg.slice(0, -2, largeJpeg.type);
    await expect(
      encodeRasterExport(truncated, source, target, "png", 0, signal),
    ).rejects.toThrow("Truncated JPEG source");
    expect(decode).toHaveBeenCalledOnce();
  });
});
