import { describe, expect, it } from "vitest";
import {
  crc32,
  createAssetZip,
  MAX_BATCH_BYTES,
  MAX_BATCH_FILES,
  safeZipName,
} from "../lib/assets/zip";

describe("bounded asset ZIP", () => {
  it("uses standard CRC32", () => {
    expect(crc32(new TextEncoder().encode("123456789"))).toBe(0xcbf43926);
  });

  it("uses flat unique names and valid ZIP headers", async () => {
    const names = new Set<string>();
    expect(safeZipName("../../a.gif", names)).toBe("a.gif");
    expect(safeZipName("a.gif", names)).toBe("a-2.gif");
    expect(safeZipName("A.gif", names)).toBe("A-3.gif");
    const bytes = new TextEncoder().encode("GIF89a");
    const zip = createAssetZip([
      { name: "a.gif", bytes },
      { name: "a.gif", bytes },
    ]);
    const view = new DataView(await zip.arrayBuffer());
    expect(view.getUint32(0, true)).toBe(0x04034b50);
    expect(view.getUint32(view.byteLength - 22, true)).toBe(0x06054b50);
    expect(view.getUint16(view.byteLength - 12, true)).toBe(2);
    const text = new TextDecoder().decode(await zip.arrayBuffer());
    expect(text).toContain("a.gif");
    expect(text).toContain("a-2.gif");
  });

  it("rejects empty selection and enforces file and byte limits", () => {
    expect(() => createAssetZip([])).toThrow();
    const tiny = new Uint8Array([1]);
    expect(() =>
      createAssetZip(
        Array.from({ length: MAX_BATCH_FILES + 1 }, () => ({
          name: "a.png",
          bytes: tiny,
        })),
      ),
    ).toThrow("file limit");
    expect(() =>
      createAssetZip([
        { name: "big.png", bytes: new Uint8Array(MAX_BATCH_BYTES + 1) },
      ]),
    ).toThrow("byte limit");
  });
});
