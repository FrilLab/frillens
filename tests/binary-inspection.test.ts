import { expect, it, vi } from "vitest";
import { inspectBinaryDetails } from "../lib/assets/binary-inspection";

vi.mock("../lib/wasm/loader", () => ({
  loadCore: async () => ({
    raster_header: () => [8, 1, 1, 0],
  }),
}));

it("retains raster dimensions and header metadata without a media decoder", async () => {
  const bytes = new Uint8Array([
    137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 2, 0,
    0, 0, 3, 8, 6, 0, 0, 0, 0, 0, 0, 0,
  ]);
  const blob = new Blob([bytes], { type: "image/png" });
  expect(await inspectBinaryDetails(blob)).toMatchObject({
    rgba8Bytes: 24,
    bitDepth: 8,
    alpha: true,
    frames: 1,
  });
});

it("does not inspect audio, video, MXF or SVG through image details", async () => {
  for (const type of [
    "audio/mpeg",
    "video/mp4",
    "application/mxf",
    "image/svg+xml",
  ]) {
    expect(await inspectBinaryDetails(new Blob(["sample"], { type }))).toEqual(
      {},
    );
  }
});

it("honors cancellation before reading image bytes", async () => {
  const controller = new AbortController();
  controller.abort();
  await expect(
    inspectBinaryDetails(
      new Blob(["sample"], { type: "image/png" }),
      controller.signal,
    ),
  ).rejects.toMatchObject({ name: "AbortError" });
});
