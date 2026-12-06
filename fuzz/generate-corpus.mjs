import fs from "node:fs";
import path from "node:path";

const CORPUS_ROOT = path.resolve("fuzz/corpus");

function writeSeed(target, name, bytes) {
  const dir = path.join(CORPUS_ROOT, target);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, name), Buffer.from(bytes));
}

// 1. Radiance HDR seeds
writeSeed("fuzz_hdr", "minimal-valid.hdr", Buffer.concat([
  Buffer.from("#?RADIANCE\nFORMAT=32-bit_rle_rgbe\n\n-Y 2 +X 2\n", "ascii"),
  Buffer.from([128, 128, 128, 128, 64, 64, 64, 128, 32, 32, 32, 128, 16, 16, 16, 128]),
]));
writeSeed("fuzz_hdr", "truncated.hdr", Buffer.from("#?RADIANCE\nFORMAT=32-bit_rle_rgbe\n\n-Y 100 +X 100\n", "ascii"));
writeSeed("fuzz_hdr", "overflow-dim.hdr", Buffer.from("#?RADIANCE\nFORMAT=32-bit_rle_rgbe\n\n-Y 4294967295 +X 4294967295\n", "ascii"));
writeSeed("fuzz_hdr", "empty.bin", Buffer.alloc(0));

// 2. KTX2 seeds (8-byte total_len prefix + KTX2 bytes)
const ktx2Magic = Buffer.from([0xab, 0x4b, 0x54, 0x58, 0x20, 0x32, 0x30, 0xbb, 0x0d, 0x0a, 0x1a, 0x0a]);
const ktx2Header = Buffer.alloc(80);
ktx2Magic.copy(ktx2Header, 0);
ktx2Header.writeUInt32LE(37, 12); // VK_FORMAT_R8G8B8A8_UNORM
ktx2Header.writeUInt32LE(1, 16);  // typeSize
ktx2Header.writeUInt32LE(4, 20);  // width
ktx2Header.writeUInt32LE(4, 24);  // height
ktx2Header.writeUInt32LE(1, 40);  // levelCount
const lenPrefix = Buffer.alloc(8);
lenPrefix.writeBigUInt64LE(128n, 0);
writeSeed("fuzz_ktx2", "minimal-header.bin", Buffer.concat([lenPrefix, ktx2Header]));
writeSeed("fuzz_ktx2", "truncated.bin", Buffer.concat([lenPrefix, ktx2Magic]));
writeSeed("fuzz_ktx2", "max-u64-len.bin", Buffer.concat([Buffer.alloc(8, 0xff), ktx2Header]));

// 3. ISO BMFF seeds (1-byte quicktime flag + boxes)
const ftyp = Buffer.from([0, 0, 0, 20, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0, 0, 0, 0, 0x69, 0x73, 0x6f, 0x6d]);
const moovEmpty = Buffer.from([0, 0, 0, 8, 0x6d, 0x6f, 0x6f, 0x76]);
const mdatSmall = Buffer.from([0, 0, 0, 12, 0x6d, 0x64, 0x61, 0x74, 1, 2, 3, 4]);
writeSeed("fuzz_iso", "mp4-skeleton.bin", Buffer.concat([Buffer.from([0]), ftyp, moovEmpty, mdatSmall]));
writeSeed("fuzz_iso", "mov-skeleton.bin", Buffer.concat([Buffer.from([1]), ftyp, moovEmpty]));
writeSeed("fuzz_iso", "zero-size-box.bin", Buffer.from([0, 0, 0, 0, 0, 0x6d, 0x6f, 0x6f, 0x76]));

// 4. GLB seeds
const jsonBytes = Buffer.from('{"asset":{"version":"2.0"}} ');
const glbHeader = Buffer.alloc(12);
glbHeader.write("glTF", 0, "ascii");
glbHeader.writeUInt32LE(2, 4);
glbHeader.writeUInt32LE(12 + 8 + jsonBytes.length, 8);
const jsonChunkHdr = Buffer.alloc(8);
jsonChunkHdr.writeUInt32LE(jsonBytes.length, 0);
jsonChunkHdr.writeUInt32LE(0x4e4f534a, 4); // JSON
writeSeed("fuzz_glb", "minimal-valid.glb", Buffer.concat([glbHeader, jsonChunkHdr, jsonBytes]));
writeSeed("fuzz_glb", "truncated.glb", glbHeader.subarray(0, 8));
writeSeed("fuzz_glb", "overflow-chunk.glb", Buffer.concat([glbHeader, Buffer.from([0xff, 0xff, 0xff, 0x7f, 0x4a, 0x53, 0x4f, 0x4e])]));

// 5. Font seeds
writeSeed("fuzz_font", "sfnt-header.bin", Buffer.from([0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x00, 0x10, 0x00, 0x00, 0x00, 0x00]));
writeSeed("fuzz_font", "woff-header.bin", Buffer.from("wOFF\x00\x01\x00\x00\x00\x00\x00\x2c", "latin1"));
writeSeed("fuzz_font", "truncated.bin", Buffer.from([0x4f, 0x54, 0x54, 0x4f]));

// 6. Raster seeds (1-byte format selector + image bytes)
const pngSig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const ihdr = Buffer.from([0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 1, 0, 0, 0, 1, 8, 2, 0, 0, 0, 0x90, 0x77, 0x53, 0xde]);
writeSeed("fuzz_raster", "png-ihdr.bin", Buffer.concat([Buffer.from([0]), pngSig, ihdr]));
writeSeed("fuzz_raster", "jpeg-soi.bin", Buffer.from([1, 0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00]));
writeSeed("fuzz_raster", "webp-riff.bin", Buffer.from([2, ...Buffer.from("RIFF\x10\x00\x00\x00WEBPVP8 ", "ascii")]));

// 7. Archive seeds (flags byte, name_len byte, name, payload)
writeSeed("fuzz_archive", "valid-store.bin", Buffer.concat([Buffer.from([0, 8]), Buffer.from("test.png", "ascii"), Buffer.from("hello world", "ascii")]));
writeSeed("fuzz_archive", "valid-deflate.bin", Buffer.concat([Buffer.from([2, 8]), Buffer.from("note.txt", "ascii"), Buffer.from("aaaaabbbbbccccc", "ascii")]));
writeSeed("fuzz_archive", "traversal.bin", Buffer.concat([Buffer.from([0, 11]), Buffer.from("../evil.txt", "ascii"), Buffer.from("x", "ascii")]));

console.log(`Generated deterministic fuzz seed corpora under ${CORPUS_ROOT}`);
