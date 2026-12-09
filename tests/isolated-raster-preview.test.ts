import { afterEach, describe, expect, it, vi } from "vitest";
import { readIsolatedRasterPreview } from "../lib/assets/isolated-raster-preview";
import { assetWorker } from "../lib/workers/client";

const source = "https://example.test/image.png";
const valid = {
  status: "valid" as const,
  bytes: 4,
  width: 16,
  height: 16,
  frames: 1,
  bitDepth: 8,
  alpha: false,
  decodedBytesEstimate: 1024,
};

describe("isolated raster preview", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("validates the same immutable bytes that it returns to the decoder", async () => {
    const bytes = new Uint8Array([1, 2, 3, 4]);
    const fetchMock = vi.fn().mockResolvedValue(new Response(bytes));
    vi.stubGlobal("fetch", fetchMock);
    const worker = vi
      .spyOn(assetWorker, "run")
      .mockImplementation(async (job) => {
        if (job.operation !== "raster.stream")
          throw new Error("unexpected job");
        expect(
          new Uint8Array(await new Response(job.stream).arrayBuffer()),
        ).toEqual(bytes);
        return valid as never;
      });
    const blob = await readIsolatedRasterPreview(
      source,
      "png",
      4,
      new AbortController().signal,
    );
    expect(new Uint8Array(await blob.arrayBuffer())).toEqual(bytes);
    expect(worker).toHaveBeenCalledOnce();
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({
      credentials: "omit",
      redirect: "error",
    });
  });

  it("rejects partial responses and oversized bytes before decoding", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response(new Uint8Array(4), { status: 206 }))
      .mockResolvedValueOnce(new Response(new Uint8Array(5)));
    vi.stubGlobal("fetch", fetchMock);
    const worker = vi.spyOn(assetWorker, "run");
    const signal = new AbortController().signal;
    await expect(
      readIsolatedRasterPreview(source, "png", 4, signal),
    ).rejects.toThrow("unavailable");
    await expect(
      readIsolatedRasterPreview(source, "png", 4, signal),
    ).rejects.toThrow("oversize");
    expect(worker).not.toHaveBeenCalled();
  });

  it("rejects invalid or over-budget decoded dimensions", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation(async () => new Response(new Uint8Array(4))),
    );
    vi.spyOn(assetWorker, "run").mockResolvedValue({ ...valid, width: 20_000 });
    await expect(
      readIsolatedRasterPreview(source, "png", 4, new AbortController().signal),
    ).rejects.toThrow("unavailable");
  });
});
