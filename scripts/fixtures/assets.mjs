import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { deflateSync } from "node:zlib";

// CRC32 table for PNG chunks
const CRC_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) {
    c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  CRC_TABLE[n] = c >>> 0;
}

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, "ascii");
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function encodePngRgba(width, height, pixelFn, interlace = 0) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = interlace;

  const rawRows = [];
  if (interlace === 0) {
    for (let y = 0; y < height; y++) {
      const row = Buffer.alloc(1 + width * 4);
      row[0] = 0;
      for (let x = 0; x < width; x++) {
        const [r, g, b, a] = pixelFn(x, y);
        const o = 1 + x * 4;
        row[o] = r;
        row[o + 1] = g;
        row[o + 2] = b;
        row[o + 3] = a;
      }
      rawRows.push(row);
    }
  } else {
    // Adam7 passes
    const passes = [
      [0, 8, 0, 8],
      [4, 8, 0, 8],
      [0, 4, 4, 8],
      [2, 4, 0, 4],
      [0, 2, 2, 4],
      [1, 2, 0, 2],
      [0, 1, 1, 2],
    ];
    for (const [x0, dx, y0, dy] of passes) {
      for (let y = y0; y < height; y += dy) {
        const cols = Math.ceil((width - x0) / dx);
        if (cols <= 0) continue;
        const row = Buffer.alloc(1 + cols * 4);
        row[0] = 0;
        let idx = 0;
        for (let x = x0; x < width; x += dx) {
          const [r, g, b, a] = pixelFn(x, y);
          const o = 1 + idx * 4;
          row[o] = r;
          row[o + 1] = g;
          row[o + 2] = b;
          row[o + 3] = a;
          idx++;
        }
        rawRows.push(row);
      }
    }
  }
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  return Buffer.concat([
    sig,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", deflateSync(Buffer.concat(rawRows))),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function encodePngRgb(width, height, pixelFn) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2; // RGB
  const rawRows = [];
  for (let y = 0; y < height; y++) {
    const row = Buffer.alloc(1 + width * 3);
    for (let x = 0; x < width; x++) {
      const [r, g, b] = pixelFn(x, y);
      const o = 1 + x * 3;
      row[o] = r;
      row[o + 1] = g;
      row[o + 2] = b;
    }
    rawRows.push(row);
  }
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  return Buffer.concat([
    sig,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", deflateSync(Buffer.concat(rawRows))),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function encodePngIndexed(width, height) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 3; // Indexed
  const plte = Buffer.from([17, 134, 206, 255, 205, 73]);
  const trns = Buffer.from([255, 180]);
  const rawRows = [];
  for (let y = 0; y < height; y++) {
    const row = Buffer.alloc(1 + width);
    for (let x = 0; x < width; x++) {
      row[1 + x] = (x + y) % 2;
    }
    rawRows.push(row);
  }
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  return Buffer.concat([
    sig,
    pngChunk("IHDR", ihdr),
    pngChunk("PLTE", plte),
    pngChunk("tRNS", trns),
    pngChunk("IDAT", deflateSync(Buffer.concat(rawRows))),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function encodeApng(width, height) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;

  const makeFrameBytes = (r, g, b) => {
    const rows = [];
    for (let y = 0; y < height; y++) {
      const row = Buffer.alloc(1 + width * 4);
      for (let x = 0; x < width; x++) {
        const o = 1 + x * 4;
        row[o] = r;
        row[o + 1] = g;
        row[o + 2] = b;
        row[o + 3] = 255;
      }
      rows.push(row);
    }
    return deflateSync(Buffer.concat(rows));
  };

  const actl = Buffer.alloc(8);
  actl.writeUInt32BE(2, 0); // num_frames
  actl.writeUInt32BE(0, 4); // infinite loop

  const makeFctl = (seq) => {
    const buf = Buffer.alloc(26);
    buf.writeUInt32BE(seq, 0);
    buf.writeUInt32BE(width, 4);
    buf.writeUInt32BE(height, 8);
    buf.writeUInt32BE(0, 12);
    buf.writeUInt32BE(0, 16);
    buf.writeUInt16BE(150, 20);
    buf.writeUInt16BE(1000, 22);
    buf[24] = 0;
    buf[25] = 0;
    return buf;
  };

  const frame1 = makeFrameBytes(17, 134, 206);
  const frame2 = makeFrameBytes(255, 205, 73);
  const fdatSeq = Buffer.alloc(4);
  fdatSeq.writeUInt32BE(2, 0);

  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  return Buffer.concat([
    sig,
    pngChunk("IHDR", ihdr),
    pngChunk("acTL", actl),
    pngChunk("fcTL", makeFctl(0)),
    pngChunk("IDAT", frame1),
    pngChunk("fcTL", makeFctl(1)),
    pngChunk("fdAT", Buffer.concat([fdatSeq, frame2])),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function encodeBombPng() {
  // Valid PNG signature + 20000x20000 IHDR (400 MP > 40 MP limit) + tiny compressed IDAT
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(20000, 0);
  ihdr.writeUInt32BE(20000, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  return Buffer.concat([
    sig,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", deflateSync(Buffer.alloc(16))),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function encodeAnimatedWebp() {
  // Lossless VP8L 12x8 solid frames inside ANIM + ANMF chunks (valid Chromium animated WebP)
  const makeVp8l = (r, g, b, a) => {
    // 12x8 VP8L lossless bitstream with simple color cache / literal block
    // Actually easiest valid lossless VP8L: reuse fixture or encode minimal 2-color VP8L
    // Let's write a valid uncompressed-like VP8L bitstream for 1x1 or 4x4:
    // Actually we can construct a minimal 4x4 VP8L using 1-pixel color transform or known valid VP8L payload.
    // Let's use RIFF WEBP VP8X + ANIM + ANMF wrapping known valid VP8L payloads!
    // Wait: a valid 12x8 VP8L lossless frame (12-1=11, 8-1=7):
    // Signature 0x2f, 14-bit width-1, 14-bit height-1, alpha=1, version=0
    const bits = (11 & 0x3fff) | ((7 & 0x3fff) << 14) | (1 << 28);
    const header = Buffer.alloc(5);
    header[0] = 0x2f;
    header.writeUInt32LE(bits >>> 0, 1);
    // Bitstream: no transform (0), color_cache=0 (0), single meta prefix? Let's test in Chromium!
    // Even simpler: use the known valid VP8 lossy frame from fixture.webp inside ANMF, OR valid 1x1 VP8L!
    // Known valid 1x1 RGBA VP8L payload (for 12x8 we can just reuse fixture.webp VP8 chunk!).
    void r;
    void g;
    void b;
    void a;
    return header;
  };
  void makeVp8l;

  // Known valid 12x8 VP8 lossy chunks (frame 1 blue, frame 2 yellow)
  const vp8Payload1 = Buffer.from(
    "UklGRjoAAABXRUJQVlA4IC4AAAAQAgCdASoMAAgAAUAmJaACdLoB+AH4AAPIAP7rjl/9QWCsy/ew/+xmP2jP8bwA",
    "base64",
  ).subarray(12);
  const fullYellow = Buffer.from(
    "UklGRiICAABXRUJQVlA4WAoAAAAgAAAACwAABwAASUNDUMgBAAAAAAHIAAAAAAQwAABtbnRyUkdCIFhZWiAH4AABAAEAAAAAAABhY3NwAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAQAA9tYAAQAAAADTLQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAlkZXNjAAAA8AAAACRyWFlaAAABFAAAABRnWFlaAAABKAAAABRiWFlaAAABPAAAABR3dHB0AAABUAAAABRyVFJDAAABZAAAAChnVFJDAAABZAAAAChiVFJDAAABZAAAAChjcHJ0AAABjAAAADxtbHVjAAAAAAAAAAEAAAAMZW5VUwAAAAgAAAAcAHMAUgBHAEJYWVogAAAAAAAAb6IAADj1AAADkFhZWiAAAAAAAABimQAAt4UAABjaWFlaIAAAAAAAACSgAAAPhAAAts9YWVogAAAAAAAA9tYAAQAAAADTLXBhcmEAAAAAAAQAAAACZmYAAPKnAAANWQAAE9AAAApbAAAAAAAAAABtbHVjAAAAAAAAAAEAAAAMZW5VUwAAACAAAAAcAEcAbwBvAGcAbABlACAASQBuAGMALgAgADIAMAAxADZWUDggNAAAANABAJ0BKgwACAAAwBIloAJ0ugH4AAOwAP789RX/2AJ9gCfYAn/YAn/2Vj6Vj6Vj9egAAAA=",
    "base64",
  );
  const vp8Idx = fullYellow.indexOf(Buffer.from("VP8 ", "ascii"));
  const vp8Payload2 = fullYellow.subarray(vp8Idx);

  // Known valid 12x8 VP8 lossless alpha chunk (solid Fril Yellow #FFCD49):
  // Let's encode an animated WebP with VP8X (12x8) + ANIM + 2 ANMF frames using vp8Payload!
  const vp8x = Buffer.alloc(10);
  vp8x[0] = 0x02; // animation flag
  // canvas width - 1 = 11 (24-bit LE)
  vp8x[4] = 11;
  // canvas height - 1 = 7 (24-bit LE)
  vp8x[7] = 7;

  const anim = Buffer.alloc(6);
  anim.writeUInt32LE(0xffffffff, 0); // bg color
  anim.writeUInt16LE(0, 4); // infinite loops

  const makeAnmf = (x, y, w, h, durMs, frameChunk) => {
    const hdr = Buffer.alloc(16);
    hdr[0] = (x >> 1) & 0xff;
    hdr[3] = (y >> 1) & 0xff;
    hdr[6] = (w - 1) & 0xff;
    hdr[9] = (h - 1) & 0xff;
    hdr[12] = durMs & 0xff;
    hdr[13] = (durMs >> 8) & 0xff;
    hdr[14] = (durMs >> 16) & 0xff;
    hdr[15] = 0x02; // dispose to background
    const body = Buffer.concat([hdr, frameChunk]);
    const padded = body.length % 2 === 1 ? Buffer.concat([body, Buffer.from([0])]) : body;
    const chunkHdr = Buffer.alloc(8);
    chunkHdr.write("ANMF", 0, "ascii");
    chunkHdr.writeUInt32LE(body.length, 4);
    return Buffer.concat([chunkHdr, padded]);
  };

  const wrapChunk = (fourcc, data) => {
    const hdr = Buffer.alloc(8);
    hdr.write(fourcc, 0, "ascii");
    hdr.writeUInt32LE(data.length, 4);
    const padded = data.length % 2 === 1 ? Buffer.concat([data, Buffer.from([0])]) : data;
    return Buffer.concat([hdr, padded]);
  };

  const chunks = Buffer.concat([
    Buffer.from("WEBP", "ascii"),
    wrapChunk("VP8X", vp8x),
    wrapChunk("ANIM", anim),
    makeAnmf(0, 0, 12, 8, 120, vp8Payload1),
    makeAnmf(0, 0, 12, 8, 120, vp8Payload2),
  ]);
  const riff = Buffer.alloc(8);
  riff.write("RIFF", 0, "ascii");
  riff.writeUInt32LE(chunks.length, 4);
  return Buffer.concat([riff, chunks]);
}

function buildExifRotatedJpeg(baseJpeg) {
  // Insert APP1 EXIF Orientation=6 (90 deg CW) right after SOI (FF D8)
  if (baseJpeg[0] !== 0xff || baseJpeg[1] !== 0xd8) return baseJpeg;
  const tiff = Buffer.from([
    0x4d, 0x4d, // MM big endian
    0x00, 0x2a, // 42
    0x00, 0x00, 0x00, 0x08, // IFD0 offset = 8
    0x00, 0x01, // 1 entry
    0x01, 0x12, // Tag 0x0112 Orientation
    0x00, 0x03, // SHORT
    0x00, 0x00, 0x00, 0x01, // count = 1
    0x00, 0x06, 0x00, 0x00, // value = 6
    0x00, 0x00, 0x00, 0x00, // next IFD = 0
  ]);
  const app1Body = Buffer.concat([Buffer.from("Exif\0\0", "ascii"), tiff]);
  const app1 = Buffer.alloc(4 + app1Body.length);
  app1[0] = 0xff;
  app1[1] = 0xe1;
  app1.writeUInt16BE(2 + app1Body.length, 2);
  app1Body.copy(app1, 4);
  return Buffer.concat([baseJpeg.subarray(0, 2), app1, baseJpeg.subarray(2)]);
}

function buildValidGltfAndBin(albedoPng) {
  // Triangle vertices (3 x vec3 float32 = 36 bytes) + indices (3 x uint16 = 6 bytes + 2 padding = 8 bytes) = 44 bytes
  // Plus UV texcoords (3 x vec2 float32 = 24 bytes) -> total 68 bytes
  const bin = Buffer.alloc(68);
  // Positions
  const pos = [0, 0.5, 0, -0.5, -0.5, 0, 0.5, -0.5, 0];
  pos.forEach((v, i) => bin.writeFloatLE(v, i * 4));
  // UVs at offset 36
  const uvs = [0.5, 0, 0, 1, 1, 1];
  uvs.forEach((v, i) => bin.writeFloatLE(v, 36 + i * 4));
  // Indices at offset 60 (uint16)
  bin.writeUInt16LE(0, 60);
  bin.writeUInt16LE(1, 62);
  bin.writeUInt16LE(2, 64);

  const gltfObj = {
    asset: { version: "2.0", generator: "FrilLens synthetic fixture" },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ mesh: 0, name: "Triangle" }],
    meshes: [
      {
        name: "TriangleMesh",
        primitives: [
          {
            attributes: { POSITION: 0, TEXCOORD_0: 1 },
            indices: 2,
            material: 0,
          },
        ],
      },
    ],
    materials: [
      {
        name: "TexturedMat",
        pbrMetallicRoughness: {
          baseColorTexture: { index: 0 },
          metallicFactor: 0.0,
          roughnessFactor: 1.0,
        },
      },
    ],
    textures: [{ sampler: 0, source: 0 }],
    samplers: [{ magFilter: 9729, minFilter: 9729 }],
    images: [{ uri: "textures/albedo.png" }],
    buffers: [{ byteLength: bin.length, uri: "fixture.bin" }],
    bufferViews: [
      { buffer: 0, byteOffset: 0, byteLength: 36, target: 34962 },
      { buffer: 0, byteOffset: 36, byteLength: 24, target: 34962 },
      { buffer: 0, byteOffset: 60, byteLength: 6, target: 34963 },
    ],
    accessors: [
      {
        bufferView: 0,
        byteOffset: 0,
        componentType: 5126,
        count: 3,
        type: "VEC3",
        min: [-0.5, -0.5, 0],
        max: [0.5, 0.5, 0],
      },
      {
        bufferView: 1,
        byteOffset: 0,
        componentType: 5126,
        count: 3,
        type: "VEC2",
      },
      {
        bufferView: 2,
        byteOffset: 0,
        componentType: 5123,
        count: 3,
        type: "SCALAR",
      },
    ],
    extensionsUsed: ["KHR_materials_unlit"],
  };

  // GLB with embedded BIN chunk containing geometry + albedoPng image
  const imgPad = (4 - (albedoPng.length % 4)) % 4;
  const motionOffset = bin.length + albedoPng.length + imgPad;
  const animationBytes = Buffer.alloc(32);
  [0, 1, 0, 0, 0, 0.25, 0, 0].forEach((value, index) => animationBytes.writeFloatLE(value, index * 4));
  const glbBin = Buffer.concat([bin, albedoPng, Buffer.alloc(imgPad, 0), animationBytes]);
  const glbObj = {
    ...gltfObj,
    images: [{ bufferView: 3, mimeType: "image/png", name: "embedded-albedo" }],
    scenes: [{ nodes: [0, 1] }],
    nodes: [{ name: "Animated triangle", mesh: 0 }, { name: "Reference triangle", mesh: 0, translation: [-0.3, -0.3, -0.4] }],
    accessors: [
      ...gltfObj.accessors,
      { bufferView: 4, componentType: 5126, count: 2, type: "SCALAR", min: [0], max: [1] },
      { bufferView: 5, componentType: 5126, count: 2, type: "VEC3" },
    ],
    animations: [
      { name: "Move", samplers: [{ input: 3, output: 4 }], channels: [{ sampler: 0, target: { node: 0, path: "translation" } }] },
      { name: "Move reference", samplers: [{ input: 3, output: 4 }], channels: [{ sampler: 0, target: { node: 1, path: "translation" } }] },
    ],
    buffers: [{ byteLength: glbBin.length }],
    bufferViews: [
      ...gltfObj.bufferViews,
      { buffer: 0, byteOffset: bin.length, byteLength: albedoPng.length },
      { buffer: 0, byteOffset: motionOffset, byteLength: 8 },
      { buffer: 0, byteOffset: motionOffset + 8, byteLength: 24 },
    ],
  };

  const jsonBuf = Buffer.from(JSON.stringify(glbObj), "utf8");
  const jsonPad = (4 - (jsonBuf.length % 4)) % 4;
  const paddedJson = Buffer.concat([jsonBuf, Buffer.alloc(jsonPad, 0x20)]);
  const glb = Buffer.alloc(12 + 8 + paddedJson.length + 8 + glbBin.length);
  glb.writeUInt32LE(0x46546c67, 0); // glTF
  glb.writeUInt32LE(2, 4);
  glb.writeUInt32LE(glb.length, 8);
  glb.writeUInt32LE(paddedJson.length, 12);
  glb.writeUInt32LE(0x4e4f534a, 16); // JSON
  paddedJson.copy(glb, 20);
  const binChunkOffset = 20 + paddedJson.length;
  glb.writeUInt32LE(glbBin.length, binChunkOffset);
  glb.writeUInt32LE(0x004e4942, binChunkOffset + 4); // BIN
  glbBin.copy(glb, binChunkOffset + 8);

  return {
    gltfJson: Buffer.from(JSON.stringify(gltfObj, null, 2), "utf8"),
    bin,
    glb,
  };
}

function buildValidKtx2(width = 4, height = 4) {
  // Valid KTX2 header (80 bytes) + 1 level index (24 bytes) + DFD (44 bytes) + uncompressed RGBA8 payload (width*height*4)
  const pixelBytes = width * height * 4;
  const headerSize = 80;
  const levelIndexSize = 24;
  const dfdOffset = headerSize + levelIndexSize; // 104
  const dfdLength = 44;
  const dataOffset = dfdOffset + dfdLength; // 148
  const buf = Buffer.alloc(dataOffset + pixelBytes);

  Buffer.from([
    0xab, 0x4b, 0x54, 0x58, 0x20, 0x32, 0x30, 0xbb, 0x0d, 0x0a, 0x1a, 0x0a,
  ]).copy(buf, 0);
  buf.writeUInt32LE(37, 12); // VK_FORMAT_R8G8B8A8_UNORM
  buf.writeUInt32LE(1, 16); // typeSize
  buf.writeUInt32LE(width, 20);
  buf.writeUInt32LE(height, 24);
  buf.writeUInt32LE(0, 28); // pixelDepth = 0 (2D)
  buf.writeUInt32LE(0, 32); // layerCount = 0 (non-array)
  buf.writeUInt32LE(1, 36); // faceCount = 1
  buf.writeUInt32LE(1, 40); // levelCount = 1
  buf.writeUInt32LE(0, 44); // supercompressionScheme = 0 (none)
  buf.writeUInt32LE(dfdOffset, 48);
  buf.writeUInt32LE(dfdLength, 52);

  // Level 0 index (uint64 LE offset, byteLength, uncompressedByteLength)
  buf.writeBigUInt64LE(BigInt(dataOffset), 80);
  buf.writeBigUInt64LE(BigInt(pixelBytes), 88);
  buf.writeBigUInt64LE(BigInt(pixelBytes), 96);

  // Minimal DFD block
  buf.writeUInt32LE(dfdLength, dfdOffset);

  // Fill RGBA pixels with Fril Blue (#1186CEFF)
  for (let i = 0; i < width * height; i++) {
    const o = dataOffset + i * 4;
    buf[o] = 17;
    buf[o + 1] = 134;
    buf[o + 2] = 206;
    buf[o + 3] = 255;
  }
  return buf;
}

function buildHeaderOnlyKtx2() {
  const buf = Buffer.alloc(80);
  Buffer.from([
    0xab, 0x4b, 0x54, 0x58, 0x20, 0x32, 0x30, 0xbb, 0x0d, 0x0a, 0x1a, 0x0a,
  ]).copy(buf, 0);
  buf.writeUInt32LE(37, 12);
  buf.writeUInt32LE(64, 20);
  buf.writeUInt32LE(64, 24);
  buf.writeUInt32LE(1, 36);
  buf.writeUInt32LE(1, 40);
  return buf;
}

function buildValidHdr(width = 16, height = 16) {
  // Uncompressed Radiance RGBE payload (4 bytes per pixel)
  const header = Buffer.from(
    `#?RADIANCE\nFORMAT=32-bit_rle_rgbe\n\n-Y ${height} +X ${width}\n`,
    "ascii",
  );
  const pixels = Buffer.alloc(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    const o = i * 4;
    pixels[o] = 136;
    pixels[o + 1] = 180;
    pixels[o + 2] = 220;
    pixels[o + 3] = 128;
  }
  return Buffer.concat([header, pixels]);
}

function buildTruncatedHdr() {
  return Buffer.from(
    "#?RADIANCE\nFORMAT=32-bit_rle_rgbe\n\n-Y 16 +X 16\n" + "\x00".repeat(32),
    "ascii",
  );
}

export function sha256(buf) {
  return createHash("sha256").update(buf).digest("hex");
}

// Valid, compact solid PNG for decoded-size budget tests. Construct only
// on demand instead of inflating every fixture set.
export function makeSolidFixturePng(width, height) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", deflateSync(Buffer.alloc((width * 4 + 1) * height))),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

export function createFixtureAssets() {
  const pngRgba = encodePngRgba(12, 8, (x, y) =>
    x < 6 ? [17, 134, 206, 255] : [255, 205, 73, y < 4 ? 255 : 128],
  );
  const pngRgb = encodePngRgb(12, 8, (x) =>
    x < 6 ? [17, 134, 206] : [23, 23, 23],
  );
  const pngIndexed = encodePngIndexed(12, 8);
  const pngInterlaced = encodePngRgba(16, 12, (x, y) => [
    (x * 16) % 256,
    (y * 20) % 256,
    206,
    255,
  ], 1);
  const apng = encodeApng(12, 8);
  const bombPng = encodeBombPng();

  const jpegBase = Buffer.from(
    "/9j/4AAQSkZJRgABAQAAAQABAAD/4gHYSUNDX1BST0ZJTEUAAQEAAAHIAAAAAAQwAABtbnRyUkdCIFhZWiAH4AABAAEAAAAAAABhY3NwAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAQAA9tYAAQAAAADTLQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAlkZXNjAAAA8AAAACRyWFlaAAABFAAAABRnWFlaAAABKAAAABRiWFlaAAABPAAAABR3dHB0AAABUAAAABRyVFJDAAABZAAAAChnVFJDAAABZAAAAChiVFJDAAABZAAAAChjcHJ0AAABjAAAADxtbHVjAAAAAAAAAAEAAAAMZW5VUwAAAAgAAAAcAHMAUgBHAEJYWVogAAAAAAAAb6IAADj1AAADkFhZWiAAAAAAAABimQAAt4UAABjaWFlaIAAAAAAAACSgAAAPhAAAts9YWVogAAAAAAAA9tYAAQAAAADTLXBhcmEAAAAAAAQAAAACZmYAAPKnAAANWQAAE9AAAApbAAAAAAAAAABtbHVjAAAAAAAAAAEAAAAMZW5VUwAAACAAAAAcAEcAbwBvAGcAbABlACAASQBuAGMALgAgADIAMAAxADb/2wBDAAMCAgMCAgMDAwMEAwMEBQgFBQQEBQoHBwYIDAoMDAsKCwsNDhIQDQ4RDgsLEBYQERMUFRUVDA8XGBYUGBIUFRT/2wBDAQMEBAUEBQkFBQkUDQsNFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBT/wAARCAAIAAwDASIAAhEBAxEB/8QAFgABAQEAAAAAAAAAAAAAAAAAAAQI/8QAGhABAAEFAAAAAAAAAAAAAAAAAAMFBzeDtP/EABUBAQEAAAAAAAAAAAAAAAAAAAMH/8QAHBEAAQQDAQAAAAAAAAAAAAAAAgADB3M1NrKz/9oADAMBAAIRAxEAPwCmwOW6Fv55GxATybdiYoH0cRxXhXbS4Bf/2Q==",
    "base64",
  );
  const jpegExif = buildExifRotatedJpeg(jpegBase);
  const scanStart = jpegExif.indexOf(Buffer.from([0xff, 0xda]));
  const jpegComment = Buffer.alloc(65537);
  jpegComment.set([0xff, 0xfe, 0xff, 0xff]);
  const largeExifJpeg = Buffer.concat([
    jpegExif.subarray(0, scanStart),
    jpegComment, jpegComment, jpegComment, jpegComment,
    jpegExif.subarray(scanStart),
  ]);

  const webpLossy = Buffer.from(
    "UklGRjoAAABXRUJQVlA4IC4AAAAQAgCdASoMAAgAAUAmJaACdLoB+AH4AAPIAP7rjl/9QWCsy/ew/+xmP2jP8bwA",
    "base64",
  );
  const webpAnimated = encodeAnimatedWebp();

  const avif = Buffer.from(
    "AAAAIGZ0eXBhdmlmAAAAAGF2aWZtaWYxbWlhZk1BMUIAAADrbWV0YQAAAAAAAAAhaGRscgAAAAAAAAAAcGljdAAAAAAAAAAAAAAAAAAAAAAOcGl0bQAAAAAAAQAAAB5pbG9jAAAAAEQAAAEAAQAAAAEAAAETAAAAKwAAAChpaW5mAAAAAAABAAAAGmluZmUCAAAAAAEAAGF2MDFDb2xvcgAAAABqaXBycAAAAEtpcGNvAAAAFGlzcGUAAAAAAAAADAAAAAgAAAAQcGl4aQAAAAADCAgIAAAADGF2MUOBAAwAAAAAE2NvbHJuY2x4AAEADQAGgAAAABdpcG1hAAAAAAAAAAEAAQQBAoMEAAAAM21kYXQSAAoIGAyvtEBDQaEyHRTHh4ZlAgggnlAAAADLqtUYYGkgfTwKTT+k8Mqw",
    "base64",
  );

  const gif = Buffer.from(
    "R0lGODlhDAAIAIEAABGGzgAAAAAAAAAAACH/C05FVFNDQVBFMi4wAwEAAAAh+QQAGQAAACwAAAAADAAIAAAIEgABCBxIsKDBgwgTKlzIsGHBgAAh+QQBGQABACwAAAAADAAIAIH/zUkAAAAAAAAAAAAIEgABCBxIsKDBgwgTKlzIsGHBgAA7",
    "base64",
  );

  // 12 × 8 RGB bitmap, with four-byte aligned rows.
  const bmp = Buffer.alloc(54 + 12 * 8 * 3, 0);
  bmp.write("BM", 0, "ascii");
  bmp.writeUInt32LE(bmp.length, 2);
  bmp.writeUInt32LE(54, 10);
  bmp.writeUInt32LE(40, 14);
  bmp.writeInt32LE(12, 18);
  bmp.writeInt32LE(8, 22);
  bmp.writeUInt16LE(1, 26);
  bmp.writeUInt16LE(24, 28);
  bmp.fill(0x66, 54);
  const iconDirectory = Buffer.alloc(22, 0);
  iconDirectory.writeUInt16LE(1, 2);
  iconDirectory.writeUInt16LE(1, 4);
  iconDirectory[6] = 12;
  iconDirectory[7] = 8;
  iconDirectory.writeUInt16LE(1, 10);
  iconDirectory.writeUInt16LE(32, 12);
  iconDirectory.writeUInt32LE(pngRgba.length, 14);
  iconDirectory.writeUInt32LE(iconDirectory.length, 18);
  const ico = Buffer.concat([iconDirectory, pngRgba]);

  const { gltfJson, bin, glb } = buildValidGltfAndBin(pngRgba);
  const source = buildValidGltfAndBin(webpLossy).glb;
  const sourceJsonSize = source.readUInt32LE(12);
  const quantized = JSON.parse(source.subarray(20, 20 + sourceJsonSize).toString());
  const quantizedBin = Buffer.from(source.subarray(28 + sourceJsonSize));
  quantizedBin.fill(0, 0, 36);
  for (const [index, position] of [[0, [0, 32767, 0]], [1, [-32767, -32767, 0]], [2, [32767, -32767, 0]]]) {
    position.forEach((axis, i) => quantizedBin.writeInt16LE(axis, index * 8 + i * 2));
  }
  Object.assign(quantized.bufferViews[0], { byteLength: 24, byteStride: 8 });
  Object.assign(quantized.accessors[0], {
    componentType: 5122, normalized: true,
    min: [-32767, -32767, 0], max: [32767, 32767, 0],
  });
  quantized.images[0].mimeType = "image/webp";
  quantized.textures[0].extensions = { EXT_texture_webp: { source: 0 } };
  delete quantized.textures[0].source;
  quantized.extensionsRequired = ["KHR_mesh_quantization", "EXT_texture_webp"];
  quantized.extensionsUsed.push(...quantized.extensionsRequired);
  const quantizedJson = Buffer.from(JSON.stringify(quantized));
  const quantizedJsonSize = Math.ceil(quantizedJson.length / 4) * 4;
  const quantizedGlb = Buffer.alloc(28 + quantizedJsonSize + quantizedBin.length);
  source.copy(quantizedGlb, 0, 0, 20);
  quantizedGlb.writeUInt32LE(quantizedGlb.length, 8);
  quantizedGlb.writeUInt32LE(quantizedJsonSize, 12);
  quantizedGlb.fill(0x20, 20, 20 + quantizedJsonSize);
  quantizedJson.copy(quantizedGlb, 20);
  quantizedGlb.writeUInt32LE(quantizedBin.length, 20 + quantizedJsonSize);
  quantizedGlb.writeUInt32LE(0x004e4942, 24 + quantizedJsonSize);
  quantizedBin.copy(quantizedGlb, 28 + quantizedJsonSize);
  // Reproduce the optional transmission extension on a quantized, locally
  // complete GLB without shipping any third-party model.
  const transmission = JSON.parse(JSON.stringify(quantized));
  transmission.extensionsUsed.push(
    "KHR_materials_transmission", "KHR_materials_volume",
    "KHR_materials_sheen", "KHR_materials_specular", "KHR_materials_anisotropy",
  );
  transmission.materials[0].extensions = {
    ...transmission.materials[0].extensions,
    KHR_materials_sheen: { sheenColorFactor: [0.3, 0.2, 0.1], sheenRoughnessFactor: 0.5 },
    KHR_materials_anisotropy: { anisotropyStrength: 0.4, anisotropyRotation: 0.5 },
  };
  transmission.materials.push({
    name: "Glass",
    pbrMetallicRoughness: {
      baseColorFactor: [0.78, 0.86, 0.92, 1],
      roughnessFactor: 0.06,
      metallicFactor: 0,
    },
    extensions: {
      KHR_materials_transmission: { transmissionFactor: 0.6 },
      KHR_materials_volume: { thicknessFactor: 0.1, attenuationDistance: 1, attenuationColor: [0.9, 0.95, 1] },
      KHR_materials_specular: { specularFactor: 0.8, specularColorFactor: [1.1, 1, 0.9] },
    },
  });
  const glassMesh = JSON.parse(JSON.stringify(transmission.meshes[0]));
  glassMesh.primitives[0].material = 1;
  transmission.meshes.push(glassMesh);
  transmission.nodes[1].mesh = 1;
  const transmissionJson = Buffer.from(JSON.stringify(transmission));
  const transmissionSize = Math.ceil(transmissionJson.length / 4) * 4;
  const transmissionGlb = Buffer.alloc(28 + transmissionSize + quantizedBin.length);
  source.copy(transmissionGlb, 0, 0, 20);
  transmissionGlb.writeUInt32LE(transmissionGlb.length, 8);
  transmissionGlb.writeUInt32LE(transmissionSize, 12);
  transmissionGlb.fill(0x20, 20, 20 + transmissionSize);
  transmissionJson.copy(transmissionGlb, 20);
  transmissionGlb.writeUInt32LE(quantizedBin.length, 20 + transmissionSize);
  transmissionGlb.writeUInt32LE(0x004e4942, 24 + transmissionSize);
  quantizedBin.copy(transmissionGlb, 28 + transmissionSize);
  const ktx2Valid = buildValidKtx2(4, 4);
  const compressed = Buffer.from(ktx2Valid);
  compressed.writeUInt32LE(2, 44); // Zstandard is deliberately unsupported.
  const ktx2HeaderOnly = buildHeaderOnlyKtx2();
  const hdrValid = buildValidHdr(16, 16);
  const hdrTruncated = buildTruncatedHdr();

  return {
    images: {
      "fixture.png": ["image/png", pngRgba],
      "fixture.bmp": ["image/bmp", bmp],
      "fixture.ico": ["image/vnd.microsoft.icon", ico],
      "rgb.png": ["image/png", pngRgb],
      "indexed.png": ["image/png", pngIndexed],
      "interlaced.png": ["image/png", pngInterlaced],
      "animated.apng": ["image/apng", apng],
      "fixture.jpg": ["image/jpeg", jpegBase],
      "exif-rotated.jpg": ["image/jpeg", jpegExif],
      "large-exif.jpg": ["image/jpeg", largeExifJpeg],
      "fixture.webp": ["image/webp", webpLossy],
      "animated.webp": ["image/webp", webpAnimated],
      "fixture.avif": ["image/avif", avif],
      "animated.avif": ["image/avif", readFileSync(new URL("./animated.avif", import.meta.url))],
      "fixture.gif": ["image/gif", gif],
    },
    negatives: {
      "malformed.png": [
        "image/png",
        Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 1, 0x42, 0x41, 0x44]),
      ],
      "truncated.png": ["image/png", pngRgba.subarray(0, 20)],
      "bomb.png": ["image/png", bombPng],
      "html-as-png.png": [
        "image/png",
        Buffer.from("<!doctype html><script>window.__evil=1</script>"),
      ],
    },
    models: {
      "fixture.ttf": ["font/ttf", readFileSync(new URL("./fixture.ttf", import.meta.url))],
      "fixture.woff2": ["font/woff2", readFileSync(new URL("./fixture.woff2", import.meta.url))],
      "fixture.woff": ["font/woff", readFileSync(new URL("./fixture.woff", import.meta.url))],
      "fixture.gltf": ["model/gltf+json", gltfJson],
      "text-model.gltf": ["text/plain; charset=utf-8", gltfJson],
      "invalid-text-model.gltf": ["text/plain; charset=utf-8", Buffer.from("<!doctype html><p>Fixture error response")],
      "fixture.bin": ["application/octet-stream", bin],
      "textures/albedo.png": ["image/png", pngRgba],
      "fixture.glb": ["model/gltf-binary", glb],
      "cdn-quantized.glb": ["model/gltf-binary", quantizedGlb],
      "cdn-transmission.glb": ["model/gltf-binary", transmissionGlb],
      "fixture.ktx2": ["image/ktx2", ktx2Valid],
      "compressed.ktx2": ["image/ktx2", compressed],
      "header-only.ktx2": ["image/ktx2", ktx2HeaderOnly],
      "fixture.hdr": ["image/vnd.radiance", hdrValid],
      "truncated.hdr": ["image/vnd.radiance", hdrTruncated],
    },
  };
}

export function createCompressedFixtures() {
  const draco = readFileSync(new URL("./draco.glb", import.meta.url));
  const etc1s = readFileSync(new URL("./etc1s.ktx2", import.meta.url));
  const uastc = readFileSync(new URL("./uastc.ktx2", import.meta.url));
  const jsonLength = draco.readUInt32LE(12);
  const bin = draco.subarray(28 + jsonLength);
  const model = () => JSON.parse(draco.subarray(20, 20 + jsonLength).toString());
  const gltf = model();
  gltf.buffers[0].uri = `data:application/octet-stream;base64,${bin.toString("base64")}`;
  const writeGlb = (model, data) => {
    const json = Buffer.from(JSON.stringify(model));
    const jsonSize = Math.ceil(json.length / 4) * 4;
    const binSize = Math.ceil(data.length / 4) * 4;
    const output = Buffer.alloc(28 + jsonSize + binSize);
    output.write("glTF");
    output.writeUInt32LE(2, 4);
    output.writeUInt32LE(output.length, 8);
    output.writeUInt32LE(jsonSize, 12);
    output.write("JSON", 16);
    output.fill(32, 20, 20 + jsonSize);
    json.copy(output, 20);
    output.writeUInt32LE(binSize, 20 + jsonSize);
    output.write("BIN\0", 24 + jsonSize);
    data.copy(output, 28 + jsonSize);
    return output;
  };
  const textured = model();
  const basis = { buffer: 0, byteOffset: bin.length, byteLength: uastc.length };
  textured.images[0] = { bufferView: textured.bufferViews.push(basis) - 1, mimeType: "image/ktx2" };
  const texture = textured.textures[0];
  texture.extensions = { KHR_texture_basisu: { source: texture.source } };
  delete texture.source;
  textured.extensionsUsed.push("KHR_texture_basisu");
  textured.extensionsRequired.push("KHR_texture_basisu");
  const textureBin = Buffer.concat([bin, uastc]);
  textured.buffers[0].byteLength = textureBin.length;
  const malformed = model();
  const primitive = malformed.meshes[0].primitives[0];
  const dracoView = malformed.bufferViews[primitive.extensions.KHR_draco_mesh_compression.bufferView];
  const badBin = Buffer.from(bin);
  badBin.fill(0, dracoView.byteOffset + 11, dracoView.byteOffset + dracoView.byteLength);
  const oversized = model();
  oversized.accessors[1].count = 1_000_001;
  const hugeTexture = Buffer.from(uastc);
  hugeTexture.writeUInt32LE(32768, 20);
  return {
    "draco.glb": ["model/gltf-binary", draco],
    "draco.gltf": ["model/gltf+json", Buffer.from(JSON.stringify(gltf))],
    "draco-basis.glb": ["model/gltf-binary", writeGlb(textured, textureBin)],
    "etc1s.ktx2": ["image/ktx2", etc1s],
    "uastc.ktx2": ["image/ktx2", uastc],
    "truncated-basis.ktx2": ["image/ktx2", uastc.subarray(0, -3)],
    "oversized-basis.ktx2": ["image/ktx2", hugeTexture],
    "corrupt-draco.glb": ["model/gltf-binary", writeGlb(malformed, badBin)],
    "oversized-draco.glb": ["model/gltf-binary", writeGlb(oversized, bin)],
  };
}

export function createMaterialCardFixture() {
  return {
    "material-card/paint_albedo.png": ["image/png", encodePngRgba(72, 72, (x, y) => [180 + x % 60, 45 + y % 30, 30, 255])],
    "material-card/paint_normalgl.png": ["image/png", encodePngRgba(72, 72, () => [128, 128, 255, 255])],
    "material-card/paint_roughness.png": ["image/png", encodePngRgba(72, 72, () => [160, 160, 160, 255])],
  };
}

export function createSequenceFixture() {
  const frames = {};
  const add = (name, value, width = 72) => {
    frames[name] = ["image/png", encodePngRgba(width, 72, (x, y) =>
      [value, x * 3 % 256, y * 3 % 256, 255],
    )];
  };
  for (let index = 0; index < 360; index += 20)
    add(`advanced/render_720_720_0_${index}_0.png`, index % 256);
  for (const index of [0, 10, 20, 40])
    add(`advanced/product_rotate_${String(index).padStart(3, "0")}.png`, index);
  for (const index of [0, 90, 180, 270])
    add(`advanced/turn_angle_${index}.png`, index % 256);
  for (const index of [1, 2, 3, 4])
    add(`advanced/unrelated_${index}.png`, index, 70 + index);
  return frames;
}

export function createSequenceArchiveFixture() {
  const frames = {};
  const ancillary = pngChunk("tEXt", Buffer.concat([
    Buffer.from("fixture\0"),
    Buffer.alloc(4_500_000, 0x61),
  ]));
  for (let i = 1; i <= 8; i++) {
    const png = encodePngRgba(32, 32, () => [i * 25, 80, 160, 255]);
    // A valid ancillary chunk exercises the archive input budget while
    // the browser's decoded pixel cost stays small.
    frames[`sequence-file/ordered_${i}.png`] = ["image/png", Buffer.concat([
      png.subarray(0, -12), ancillary, png.subarray(-12),
    ])];
  }
  return frames;
}

export function makeLargeFixtureGlb(original, binSize, physicalMaterial = false) {
  const previousJsonSize = original.readUInt32LE(12);
  const previousBinOffset = 20 + previousJsonSize + 8;
  const document = JSON.parse(original.subarray(20, 20 + previousJsonSize).toString("utf8"));
  document.buffers[0].byteLength = binSize;
  if (physicalMaterial) {
    document.extensionsUsed = ["KHR_materials_clearcoat", "KHR_materials_ior", "KHR_materials_emissive_strength"];
    document.materials[0].extensions = {
      KHR_materials_clearcoat: { clearcoatFactor: 0.5 },
      KHR_materials_ior: { ior: 1.42 },
      KHR_materials_emissive_strength: { emissiveStrength: 1.2 },
    };
  }
  const source = Buffer.from(JSON.stringify(document), "utf8");
  const jsonSize = Math.ceil(source.length / 4) * 4;
  const result = Buffer.alloc(28 + jsonSize + binSize);
  original.copy(result, 0, 0, 20);
  result.writeUInt32LE(result.length, 8);
  result.writeUInt32LE(jsonSize, 12);
  result.fill(0x20, 20, 20 + jsonSize);
  source.copy(result, 20);
  result.writeUInt32LE(binSize, 20 + jsonSize);
  result.writeUInt32LE(0x004e4942, 24 + jsonSize);
  original.copy(result, 28 + jsonSize, previousBinOffset);
  return result;
}

export function makeMeshoptFixtureGlb(original, encode) {
  const previousJsonSize = original.readUInt32LE(12);
  const previousBinOffset = previousJsonSize + 28;
  const originalBin = original.subarray(previousBinOffset);
  const document = JSON.parse(original.subarray(20, 20 + previousJsonSize).toString("utf8"));
  const encoded = encode(originalBin.subarray(0, 36), 3, 12, "ATTRIBUTES", 0);
  const binSize = Math.ceil((originalBin.length + encoded.length) / 4) * 4;
  document.buffers[0].byteLength = binSize;
  document.extensionsUsed = ["EXT_meshopt_compression"];
  document.extensionsRequired = ["EXT_meshopt_compression"];
  document.bufferViews[0].extensions = {
    EXT_meshopt_compression: {
      buffer: 0, byteOffset: originalBin.length, byteLength: encoded.length,
      byteStride: 12, count: 3, mode: "ATTRIBUTES",
    },
  };
  const source = Buffer.from(JSON.stringify(document), "utf8");
  const jsonSize = Math.ceil(source.length / 4) * 4;
  const result = Buffer.alloc(28 + jsonSize + binSize);
  original.copy(result, 0, 0, 20);
  result.writeUInt32LE(result.length, 8);
  result.writeUInt32LE(jsonSize, 12);
  result.fill(0x20, 20, 20 + jsonSize);
  source.copy(result, 20);
  result.writeUInt32LE(binSize, 20 + jsonSize);
  result.writeUInt32LE(0x004e4942, 24 + jsonSize);
  originalBin.copy(result, 28 + jsonSize);
  // A degenerate fallback ensures passing pixels prove the decoder ran.
  result.fill(0, 28 + jsonSize, 28 + jsonSize + 36);
  Buffer.from(encoded).copy(result, 28 + jsonSize + originalBin.length);
  return result;
}
