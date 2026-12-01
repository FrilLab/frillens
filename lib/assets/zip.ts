export const MAX_BATCH_FILES = 20;
export const MAX_BATCH_BYTES = 25 * 1024 * 1024;

export interface ZipEntry {
  name: string;
  bytes: Uint8Array<ArrayBuffer>;
}

export function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let i = 0; i < 8; i++) {
      crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

export function safeZipName(name: string, used: Set<string>): string {
  const leaf = name.split(/[\\/]/).pop() || "asset";
  const safe = leaf.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 100);
  const base = safe.replace(/^\.+/, "") || "asset";
  const dot = base.lastIndexOf(".");
  const stem = dot > 0 ? base.slice(0, dot) : base;
  const ext = dot > 0 ? base.slice(dot) : "";
  let unique = base;
  let suffix = 2;
  while (used.has(unique.toLowerCase())) {
    unique = `${stem}-${suffix}${ext}`;
    suffix += 1;
  }
  used.add(unique.toLowerCase());
  return unique;
}

// ZIP32 stored entries only: no compression dependency, no paths, bounded size.
export function createAssetZip(entries: ZipEntry[]): Blob {
  if (entries.length === 0 || entries.length > MAX_BATCH_FILES) {
    throw new Error("file limit");
  }
  let total = 0;
  let offset = 0;
  let directorySize = 0;
  const parts: BlobPart[] = [];
  const directory: BlobPart[] = [];
  const names = new Set<string>();
  for (const entry of entries) {
    total += entry.bytes.length;
    if (total > MAX_BATCH_BYTES) throw new Error("byte limit");
    const name = new TextEncoder().encode(safeZipName(entry.name, names));
    const checksum = crc32(entry.bytes);
    const local = new Uint8Array(30);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(12, 33, true);
    lv.setUint32(14, checksum, true);
    lv.setUint32(18, entry.bytes.length, true);
    lv.setUint32(22, entry.bytes.length, true);
    lv.setUint16(26, name.length, true);
    parts.push(local, name, entry.bytes);

    const central = new Uint8Array(46);
    const cv = new DataView(central.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(14, 33, true);
    cv.setUint32(16, checksum, true);
    cv.setUint32(20, entry.bytes.length, true);
    cv.setUint32(24, entry.bytes.length, true);
    cv.setUint16(28, name.length, true);
    cv.setUint32(42, offset, true);
    directory.push(central, name);
    directorySize += central.length + name.length;
    offset += local.length + name.length + entry.bytes.length;
  }
  const end = new Uint8Array(22);
  const view = new DataView(end.buffer);
  view.setUint32(0, 0x06054b50, true);
  view.setUint16(8, entries.length, true);
  view.setUint16(10, entries.length, true);
  view.setUint32(12, directorySize, true);
  view.setUint32(16, offset, true);
  return new Blob([...parts, ...directory, end], { type: "application/zip" });
}
