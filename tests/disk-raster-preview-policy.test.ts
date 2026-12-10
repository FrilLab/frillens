import { describe, expect, it } from "vitest";
import {
  MAX_DISK_RASTER_BYTES,
  reducedRasterSize,
} from "../lib/assets/raster-preview-policy";
import { type Job, matchesResult } from "../lib/workers/protocol";

describe("disk raster preview policy", () => {
  const job: Job = {
    operation: "raster.disk-preview",
    stream: new ReadableStream(),
    format: "png",
    size: 24 * 1024 * 1024,
    edge: 1024,
  };
  const result = {
    blob: new Blob(["preview"], { type: "image/png" }),
    sourceBytes: 24 * 1024 * 1024,
    sourceWidth: 2048,
    sourceHeight: 1024,
    frames: 1,
    previewWidth: 1024,
    previewHeight: 512,
  };

  it("preserves aspect ratio and does not upscale small assets", () => {
    expect(reducedRasterSize(2048, 1024, 1024)).toEqual({
      width: 1024,
      height: 512,
    });
    expect(reducedRasterSize(1, 2, 180)).toEqual({ width: 1, height: 2 });
  });

  it("rejects forged dimensions, sizes, and output MIME types", () => {
    expect(matchesResult(job, result)).toBe(true);
    expect(matchesResult(job, { ...result, previewWidth: 2048 })).toBe(false);
    expect(matchesResult(job, { ...result, sourceWidth: 20_000 })).toBe(false);
    expect(
      matchesResult(job, { ...result, sourceBytes: MAX_DISK_RASTER_BYTES + 1 }),
    ).toBe(false);
    expect(matchesResult(job, { ...result, blob: new Blob(["x"]) })).toBe(
      false,
    );
  });
});
