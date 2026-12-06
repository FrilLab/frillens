export interface Mp4Box {
  type: string;
  offset: number;
  size: number;
  headerSize: number;
  data: Uint8Array;
}

export function concatBytes(chunks: readonly Uint8Array[]): Uint8Array {
  let total = 0;
  for (const c of chunks) total += c.byteLength;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

export function asciiBytes(text: string): Uint8Array {
  const out = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i++) {
    out[i] = text.charCodeAt(i) & 0xff;
  }
  return out;
}

export function writeUint16BE(val: number): Uint8Array {
  const out = new Uint8Array(2);
  new DataView(out.buffer).setUint16(0, val & 0xffff, false);
  return out;
}

export function writeUint32BE(val: number): Uint8Array {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, val >>> 0, false);
  return out;
}

export function writeInt32BE(val: number): Uint8Array {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setInt32(0, val | 0, false);
  return out;
}

export function writeUint64BE(val: number): Uint8Array {
  const out = new Uint8Array(8);
  const view = new DataView(out.buffer);
  const hi = Math.floor(val / 0x100000000);
  const lo = val >>> 0;
  view.setUint32(0, hi >>> 0, false);
  view.setUint32(4, lo, false);
  return out;
}

export function mp4Box(type: string, ...payloads: Uint8Array[]): Uint8Array {
  let bodyLen = 0;
  for (const p of payloads) bodyLen += p.byteLength;
  const total = 8 + bodyLen;
  const out = new Uint8Array(total);
  const view = new DataView(out.buffer);
  view.setUint32(0, total, false);
  out[4] = type.charCodeAt(0);
  out[5] = type.charCodeAt(1);
  out[6] = type.charCodeAt(2);
  out[7] = type.charCodeAt(3);
  let offset = 8;
  for (const p of payloads) {
    out.set(p, offset);
    offset += p.byteLength;
  }
  return out;
}

export function mp4FullBox(
  type: string,
  version: number,
  flags: number,
  ...payloads: Uint8Array[]
): Uint8Array {
  const vf = new Uint8Array(4);
  vf[0] = version & 0xff;
  vf[1] = (flags >>> 16) & 0xff;
  vf[2] = (flags >>> 8) & 0xff;
  vf[3] = flags & 0xff;
  return mp4Box(type, vf, ...payloads);
}

export function parseTopLevelBoxes(bytes: Uint8Array): Mp4Box[] {
  const boxes: Mp4Box[] = [];
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 0;
  while (offset + 8 <= bytes.length && boxes.length < 4096) {
    const rawSize = view.getUint32(offset, false);
    const type = String.fromCharCode(
      bytes[offset + 4] ?? 0,
      bytes[offset + 5] ?? 0,
      bytes[offset + 6] ?? 0,
      bytes[offset + 7] ?? 0,
    );
    const headerSize = rawSize === 1 ? 16 : 8;
    if (offset + headerSize > bytes.length) break;
    const size =
      rawSize === 1
        ? Number(view.getBigUint64(offset + 8, false))
        : rawSize === 0
          ? bytes.length - offset
          : rawSize;
    if (
      !Number.isSafeInteger(size) ||
      size < headerSize ||
      offset + size > bytes.length
    ) {
      break;
    }
    boxes.push({
      type,
      offset,
      size,
      headerSize,
      data: bytes.subarray(offset, offset + size),
    });
    offset += size;
  }
  return boxes;
}

export function boxBody(box: Mp4Box): Uint8Array {
  return box.data.subarray(box.headerSize);
}

/**
 * Rewrites track_ID inside a cloned trak box (tkhd).
 */
export function rewriteTrakId(
  trakData: Uint8Array,
  newTrackId: number,
): Uint8Array {
  const clone = new Uint8Array(trakData);
  const children = parseTopLevelBoxes(clone.subarray(8));
  const tkhd = children.find((b) => b.type === "tkhd");
  if (!tkhd) return clone;
  const view = new DataView(clone.buffer, clone.byteOffset, clone.byteLength);
  const tkhdBodyStart = 8 + tkhd.offset + tkhd.headerSize;
  const version = clone[tkhdBodyStart] ?? 0;
  const trackIdOffset = version === 1 ? tkhdBodyStart + 20 : tkhdBodyStart + 12;
  if (trackIdOffset + 4 <= clone.byteLength) {
    view.setUint32(trackIdOffset, newTrackId >>> 0, false);
  }
  return clone;
}

/**
 * Extracts mdhd timescale from a trak box.
 */
export function extractTrakTimescale(trakData: Uint8Array): number {
  const children = parseTopLevelBoxes(trakData.subarray(8));
  const mdia = children.find((b) => b.type === "mdia");
  if (!mdia) return 90000;
  const mdiaChildren = parseTopLevelBoxes(boxBody(mdia));
  const mdhd = mdiaChildren.find((b) => b.type === "mdhd");
  if (!mdhd) return 90000;
  const body = boxBody(mdhd);
  const view = new DataView(body.buffer, body.byteOffset, body.byteLength);
  const version = body[0] ?? 0;
  const offset = version === 1 ? 20 : 12;
  if (offset + 4 > body.byteLength) return 90000;
  return view.getUint32(offset, false) || 90000;
}

/**
 * Creates a trex box for a given track_ID.
 */
export function createTrexBox(trackId: number): Uint8Array {
  return mp4FullBox(
    "trex",
    0,
    0,
    writeUint32BE(trackId),
    writeUint32BE(1), // default_sample_description_index
    writeUint32BE(0), // default_sample_duration
    writeUint32BE(0), // default_sample_size
    writeUint32BE(0), // default_sample_flags
  );
}

/**
 * Merges a video init segment (ftyp + moov) and an audio init segment (ftyp + moov)
 * into a single valid two-track fMP4 init segment (track 1 = video, track 2 = audio).
 */
export function mergeInitSegments(
  videoInit: Uint8Array,
  audioInit: Uint8Array,
): { initBytes: Uint8Array; videoTimescale: number; audioTimescale: number } {
  const vBoxes = parseTopLevelBoxes(videoInit);
  const aBoxes = parseTopLevelBoxes(audioInit);
  const ftyp = vBoxes.find((b) => b.type === "ftyp");
  const vMoov = vBoxes.find((b) => b.type === "moov");
  const aMoov = aBoxes.find((b) => b.type === "moov");
  if (!vMoov || !aMoov) {
    throw new Error("missing_moov_in_init_segment");
  }

  const vChildren = parseTopLevelBoxes(boxBody(vMoov));
  const aChildren = parseTopLevelBoxes(boxBody(aMoov));

  const mvhdOrig = vChildren.find((b) => b.type === "mvhd");
  const vTrakOrig = vChildren.find((b) => b.type === "trak");
  const aTrakOrig = aChildren.find((b) => b.type === "trak");
  if (!mvhdOrig || !vTrakOrig || !aTrakOrig) {
    throw new Error("incomplete_init_moov_tracks");
  }

  // Clone mvhd and set next_track_ID = 3
  const mvhd = new Uint8Array(mvhdOrig.data);
  const mvhdView = new DataView(mvhd.buffer, mvhd.byteOffset, mvhd.byteLength);
  if (mvhd.byteLength >= 4) {
    mvhdView.setUint32(mvhd.byteLength - 4, 3, false);
  }

  const videoTrak = rewriteTrakId(vTrakOrig.data, 1);
  const audioTrak = rewriteTrakId(aTrakOrig.data, 2);
  const videoTimescale = extractTrakTimescale(videoTrak);
  const audioTimescale = extractTrakTimescale(audioTrak);

  // Build mvex with trex for track 1 and track 2 (preserving original trex defaults if present)
  const vMvex = vChildren.find((b) => b.type === "mvex");
  const aMvex = aChildren.find((b) => b.type === "mvex");
  const vTrexOrig = vMvex
    ? parseTopLevelBoxes(boxBody(vMvex)).find((b) => b.type === "trex")
    : undefined;
  const aTrexOrig = aMvex
    ? parseTopLevelBoxes(boxBody(aMvex)).find((b) => b.type === "trex")
    : undefined;

  let vTrex: Uint8Array;
  if (vTrexOrig) {
    vTrex = new Uint8Array(vTrexOrig.data);
    new DataView(vTrex.buffer, vTrex.byteOffset, vTrex.byteLength).setUint32(
      12,
      1,
      false,
    );
  } else {
    vTrex = createTrexBox(1);
  }

  let aTrex: Uint8Array;
  if (aTrexOrig) {
    aTrex = new Uint8Array(aTrexOrig.data);
    new DataView(aTrex.buffer, aTrex.byteOffset, aTrex.byteLength).setUint32(
      12,
      2,
      false,
    );
  } else {
    aTrex = createTrexBox(2);
  }

  const mvex = mp4Box("mvex", vTrex, aTrex);
  const moov = mp4Box("moov", mvhd, videoTrak, audioTrak, mvex);

  const ftypBytes =
    ftyp?.data ??
    mp4Box(
      "ftyp",
      asciiBytes("isom"),
      writeUint32BE(0x200),
      asciiBytes("isomiso5iso6mp41"),
    );

  return {
    initBytes: concatBytes([ftypBytes, moov]),
    videoTimescale,
    audioTimescale,
  };
}

/**
 * Rewrites a media segment's moof+mdat boxes with a new sequence_number,
 * track_ID, and optional baseMediaDecodeTime offset (for discontinuity alignment).
 */
export function rewriteFmp4Segment(
  segmentBytes: Uint8Array,
  options: {
    sequenceNumber: number;
    trackId?: number;
    tfdtOffset?: number;
  },
): {
  bytes: Uint8Array;
  baseDecodeTime?: number | undefined;
  endDecodeTime?: number | undefined;
} {
  const boxes = parseTopLevelBoxes(segmentBytes);
  const outChunks: Uint8Array[] = [];
  let seq = options.sequenceNumber;
  let firstBaseTime: number | undefined;
  let lastEndTime: number | undefined;

  for (const box of boxes) {
    if (box.type === "styp" || box.type === "sidx" || box.type === "free") {
      // Skip per-segment sidx/styp so combined output stays clean & consistent.
      continue;
    }
    if (box.type === "moof") {
      const moof = new Uint8Array(box.data);
      const view = new DataView(moof.buffer, moof.byteOffset, moof.byteLength);
      const children = parseTopLevelBoxes(moof.subarray(8));
      for (const child of children) {
        const absBody = 8 + child.offset + child.headerSize;
        if (child.type === "mfhd" && absBody + 8 <= moof.byteLength) {
          view.setUint32(absBody + 4, seq >>> 0, false);
          seq++;
        } else if (child.type === "traf") {
          const trafChildren = parseTopLevelBoxes(
            moof.subarray(absBody, 8 + child.offset + child.size),
          );
          let defaultSampleDur = 0;
          for (const tc of trafChildren) {
            const tcBody = absBody + tc.offset + tc.headerSize;
            if (tc.type === "tfhd" && tcBody + 8 <= moof.byteLength) {
              if (options.trackId !== undefined) {
                view.setUint32(tcBody + 4, options.trackId >>> 0, false);
              }
              const flags =
                ((moof[tcBody + 1] ?? 0) << 16) |
                ((moof[tcBody + 2] ?? 0) << 8) |
                (moof[tcBody + 3] ?? 0);
              let cursor = tcBody + 8;
              if (flags & 0x000001) cursor += 8; // base_data_offset
              if (flags & 0x000002) cursor += 4; // sample_description_index
              if (flags & 0x000008 && cursor + 4 <= moof.byteLength) {
                defaultSampleDur = view.getUint32(cursor, false);
              }
            } else if (tc.type === "tfdt" && tcBody + 8 <= moof.byteLength) {
              const ver = moof[tcBody] ?? 0;
              if (ver === 1 && tcBody + 12 <= moof.byteLength) {
                const orig = Number(view.getBigUint64(tcBody + 4, false));
                const adjusted = Math.max(0, orig + (options.tfdtOffset ?? 0));
                if (firstBaseTime === undefined) firstBaseTime = adjusted;
                if (options.tfdtOffset) {
                  view.setBigUint64(
                    tcBody + 4,
                    BigInt(Math.round(adjusted)),
                    false,
                  );
                }
              } else {
                const orig = view.getUint32(tcBody + 4, false);
                const adjusted = Math.max(0, orig + (options.tfdtOffset ?? 0));
                if (firstBaseTime === undefined) firstBaseTime = adjusted;
                if (options.tfdtOffset) {
                  view.setUint32(tcBody + 4, adjusted >>> 0, false);
                }
              }
            } else if (tc.type === "trun" && tcBody + 8 <= moof.byteLength) {
              const flags =
                ((moof[tcBody + 1] ?? 0) << 16) |
                ((moof[tcBody + 2] ?? 0) << 8) |
                (moof[tcBody + 3] ?? 0);
              const sampleCount = view.getUint32(tcBody + 4, false);
              let cursor = tcBody + 8;
              if (flags & 0x000001) cursor += 4; // data_offset
              if (flags & 0x000004) cursor += 4; // first_sample_flags
              let totalDur = 0;
              const hasDur = Boolean(flags & 0x000100);
              const hasSize = Boolean(flags & 0x000200);
              const hasFlags = Boolean(flags & 0x000400);
              const hasCto = Boolean(flags & 0x000800);
              for (let s = 0; s < sampleCount; s++) {
                if (hasDur && cursor + 4 <= moof.byteLength) {
                  totalDur += view.getUint32(cursor, false);
                  cursor += 4;
                } else {
                  totalDur += defaultSampleDur;
                }
                if (hasSize) cursor += 4;
                if (hasFlags) cursor += 4;
                if (hasCto) cursor += 4;
              }
              if (firstBaseTime !== undefined && totalDur > 0) {
                lastEndTime = firstBaseTime + totalDur;
              }
            }
          }
        }
      }
      outChunks.push(moof);
    } else if (box.type === "mdat") {
      outChunks.push(box.data);
    }
  }

  return {
    bytes: concatBytes(outChunks),
    baseDecodeTime: firstBaseTime,
    endDecodeTime: lastEndTime,
  };
}
