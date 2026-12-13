import { describe, expect, it, vi } from "vitest";
import { verifyKtx2Payload } from "../lib/assets/ktx2-payload";
import { createFixtureAssets } from "../scripts/fixtures/assets.mjs";

function rgba() {
  const fixture = createFixtureAssets().models["fixture.ktx2"]?.[1];
  if (!fixture) throw new Error("missing KTX2 fixture");
  return new Uint8Array(fixture);
}

describe("KTX2 full-payload coverage", () => {
  it("checks exact RGBA8 mip lengths and rejects overlap", async () => {
    const bytes = rgba();
    const decode = vi.fn(async () => {});
    expect((await verifyKtx2Payload(bytes, decode)).validationStatus).toBe(
      "validated_payload",
    );
    expect(decode).not.toHaveBeenCalled();
    const view = new DataView(bytes.buffer);
    view.setBigUint64(88, 4n, true);
    view.setBigUint64(96, 4n, true);
    await expect(verifyKtx2Payload(bytes, decode)).rejects.toThrow(
      "invalid KTX2 RGBA8 mip length",
    );
    const overlap = rgba();
    const header = new DataView(overlap.buffer);
    header.setBigUint64(80, BigInt(header.getUint32(48, true)), true);
    await expect(verifyKtx2Payload(overlap, decode)).rejects.toThrow(
      "overlapping KTX2 payload",
    );
  });

  it("does not promote unsupported layouts or unknown compression", async () => {
    const bytes = rgba();
    const view = new DataView(bytes.buffer);
    const decode = vi.fn(async () => {});
    view.setUint32(12, 131, true);
    expect((await verifyKtx2Payload(bytes, decode)).validationStatus).toBe(
      "header_only",
    );
    view.setUint32(44, 99, true);
    expect((await verifyKtx2Payload(bytes, decode)).validationStatus).toBe(
      "unsupported_compression",
    );
    expect(decode).not.toHaveBeenCalled();
  });
});
