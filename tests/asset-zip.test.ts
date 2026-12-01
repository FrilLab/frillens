import { describe, expect, it } from "vitest";
import { crc32, createAssetZip, safeZipName } from "../lib/assets/zip";

describe("bounded asset ZIP", () => {
  it("uses standard CRC32", () => {
    expect(crc32(new TextEncoder().encode("123456789"))).toBe(0xcbf43926);
  });

  it("uses flat unique names and valid ZIP headers", async () => {
    expect(safeZipName("../../a.gif", 0)).toBe("1-a.gif");
    expect(safeZipName("a.gif", 1)).toBe("2-a.gif");
    const bytes = new TextEncoder().encode("GIF89a");
    const zip = createAssetZip([{ name: "a.gif", bytes }]);
    const view = new DataView(await zip.arrayBuffer());
    expect(view.getUint32(0, true)).toBe(0x04034b50);
    expect(view.getUint32(view.byteLength - 22, true)).toBe(0x06054b50);
    expect(view.getUint16(view.byteLength - 12, true)).toBe(1);
  });

  it("rejects empty selection", () => {
    expect(() => createAssetZip([])).toThrow();
  });
});
