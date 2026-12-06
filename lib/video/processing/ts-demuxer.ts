export interface TsVideoSample {
  data: Uint8Array;
  pts: number;
  dts: number;
  isKeyframe: boolean;
}

export interface TsAudioSample {
  data: Uint8Array;
  pts: number;
  duration: number;
}

export interface TsVideoTrackConfig {
  sps: Uint8Array;
  pps: Uint8Array;
  width: number;
  height: number;
}

export interface TsAudioTrackConfig {
  profile: number;
  sampleRateIndex: number;
  sampleRate: number;
  channelConfig: number;
  audioSpecificConfig: Uint8Array;
}

export interface DemuxedTsSegment {
  videoConfig?: TsVideoTrackConfig | undefined;
  audioConfig?: TsAudioTrackConfig | undefined;
  videoSamples: TsVideoSample[];
  audioSamples: TsAudioSample[];
}

const ADTS_SAMPLE_RATES = [
  96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025,
  8000, 7350,
];

function parsePesTimestamp(bytes: Uint8Array, offset: number): number {
  const b0 = bytes[offset] ?? 0;
  const b1 = bytes[offset + 1] ?? 0;
  const b2 = bytes[offset + 2] ?? 0;
  const b3 = bytes[offset + 3] ?? 0;
  const b4 = bytes[offset + 4] ?? 0;
  return (
    (b0 & 0x0e) * 536870912 + // << 29
    ((b1 & 0xff) << 22) +
    ((b2 & 0xfe) << 14) +
    ((b3 & 0xff) << 7) +
    ((b4 & 0xfe) >>> 1)
  );
}

/**
 * Minimal Exp-Golomb bit reader to extract width & height from H.264 SPS.
 */
function parseSpsDimensions(sps: Uint8Array): {
  width: number;
  height: number;
} {
  // Remove emulation prevention bytes (0x00 0x00 0x03 -> 0x00 0x00)
  const rbsp: number[] = [];
  for (let i = 1; i < sps.length; i++) {
    if (
      i >= 2 &&
      sps[i] === 0x03 &&
      sps[i - 1] === 0x00 &&
      sps[i - 2] === 0x00
    ) {
      continue;
    }
    rbsp.push(sps[i] ?? 0);
  }
  let bitPos = 0;
  const readBits = (n: number): number => {
    let val = 0;
    for (let i = 0; i < n; i++) {
      const byteIdx = bitPos >>> 3;
      const bitIdx = 7 - (bitPos & 7);
      val = (val << 1) | (((rbsp[byteIdx] ?? 0) >>> bitIdx) & 1);
      bitPos++;
    }
    return val;
  };
  const readUE = (): number => {
    let zeros = 0;
    while (bitPos < rbsp.length * 8 && readBits(1) === 0 && zeros < 32) {
      zeros++;
    }
    return zeros === 0 ? 0 : (1 << zeros) - 1 + readBits(zeros);
  };
  const readSE = (): number => {
    const val = readUE();
    return val & 1 ? (val + 1) >>> 1 : -(val >>> 1);
  };

  try {
    const profileIdc = readBits(8);
    readBits(8); // constraint flags
    readBits(8); // level_idc
    readUE(); // seq_parameter_set_id
    let chromaFormatIdc = 1;
    if (
      [100, 110, 122, 244, 44, 83, 86, 118, 128, 138, 139, 134].includes(
        profileIdc,
      )
    ) {
      chromaFormatIdc = readUE();
      if (chromaFormatIdc === 3) readBits(1);
      readUE(); // bit_depth_luma_minus8
      readUE(); // bit_depth_chroma_minus8
      readBits(1); // qpprime_y_zero_transform_bypass_flag
      if (readBits(1)) {
        const count = chromaFormatIdc !== 3 ? 8 : 12;
        for (let i = 0; i < count; i++) {
          if (readBits(1)) {
            const size = i < 6 ? 16 : 64;
            let lastScale = 8;
            let nextScale = 8;
            for (let j = 0; j < size; j++) {
              if (nextScale !== 0) {
                nextScale = (lastScale + readSE() + 256) % 256;
              }
              lastScale = nextScale === 0 ? lastScale : nextScale;
            }
          }
        }
      }
    }
    readUE(); // log2_max_frame_num_minus4
    const picOrderCntType = readUE();
    if (picOrderCntType === 0) {
      readUE();
    } else if (picOrderCntType === 1) {
      readBits(1);
      readSE();
      readSE();
      const numRef = readUE();
      for (let i = 0; i < numRef; i++) readSE();
    }
    readUE(); // max_num_ref_frames
    readBits(1); // gaps_in_frame_num_value_allowed_flag
    const picWidthInMbsMinus1 = readUE();
    const picHeightInMapUnitsMinus1 = readUE();
    const frameMbsOnlyFlag = readBits(1);
    if (!frameMbsOnlyFlag) readBits(1);
    readBits(1); // direct_8x8_inference_flag
    let cropLeft = 0;
    let cropRight = 0;
    let cropTop = 0;
    let cropBottom = 0;
    if (readBits(1)) {
      cropLeft = readUE();
      cropRight = readUE();
      cropTop = readUE();
      cropBottom = readUE();
    }
    const subWidthC = chromaFormatIdc === 1 || chromaFormatIdc === 2 ? 2 : 1;
    const subHeightC = chromaFormatIdc === 1 ? 2 : 1;
    const cropUnitX = chromaFormatIdc === 0 ? 1 : subWidthC;
    const cropUnitY =
      (chromaFormatIdc === 0 ? 1 : subHeightC) * (2 - frameMbsOnlyFlag);
    const width =
      (picWidthInMbsMinus1 + 1) * 16 - (cropLeft + cropRight) * cropUnitX;
    const height =
      (2 - frameMbsOnlyFlag) * (picHeightInMapUnitsMinus1 + 1) * 16 -
      (cropTop + cropBottom) * cropUnitY;
    if (width > 0 && height > 0 && width <= 16384 && height <= 16384) {
      return { width, height };
    }
  } catch {
    // Fallback below
  }
  return { width: 1280, height: 720 };
}

function splitAnnexBNalus(data: Uint8Array): Uint8Array[] {
  const nalus: Uint8Array[] = [];
  const len = data.length;
  let i = 0;
  let start = -1;
  while (i + 2 < len) {
    let scLen = 0;
    if (data[i] === 0 && data[i + 1] === 0 && data[i + 2] === 1) {
      scLen = 3;
    } else if (
      i + 3 < len &&
      data[i] === 0 &&
      data[i + 1] === 0 &&
      data[i + 2] === 0 &&
      data[i + 3] === 1
    ) {
      scLen = 4;
    }
    if (scLen > 0) {
      if (start >= 0 && i > start) {
        nalus.push(data.subarray(start, i));
      }
      start = i + scLen;
      i += scLen;
    } else {
      i++;
    }
  }
  if (start >= 0 && start < len) {
    nalus.push(data.subarray(start, len));
  }
  return nalus;
}

/**
 * Demuxes a 188-byte MPEG-TS segment containing H.264 video and/or AAC ADTS audio
 * into elementary samples and codec configuration records ready for fMP4 muxing.
 */
export function demuxMpegTsSegment(bytes: Uint8Array): DemuxedTsSegment {
  const PACKET_SIZE = 188;
  let pmtPid = -1;
  let videoPid = -1;
  let audioPid = -1;

  const videoPesList: Uint8Array[] = [];
  const audioPesList: Uint8Array[] = [];
  const currentVideoPes: Uint8Array[] = [];
  const currentAudioPes: Uint8Array[] = [];

  const flushPes = (chunks: Uint8Array[], target: Uint8Array[]) => {
    if (chunks.length === 0) return;
    let total = 0;
    for (const c of chunks) total += c.byteLength;
    const merged = new Uint8Array(total);
    let pos = 0;
    for (const c of chunks) {
      merged.set(c, pos);
      pos += c.byteLength;
    }
    target.push(merged);
    chunks.length = 0;
  };

  // Find initial sync byte
  let offset = 0;
  while (offset + PACKET_SIZE <= bytes.length && bytes[offset] !== 0x47) {
    offset++;
  }

  for (; offset + PACKET_SIZE <= bytes.length; offset += PACKET_SIZE) {
    if (bytes[offset] !== 0x47) break;
    const b1 = bytes[offset + 1] ?? 0;
    const b2 = bytes[offset + 2] ?? 0;
    const b3 = bytes[offset + 3] ?? 0;

    const pusi = Boolean(b1 & 0x40);
    const pid = ((b1 & 0x1f) << 8) | b2;
    const hasAdaptation = Boolean(b3 & 0x20);
    const hasPayload = Boolean(b3 & 0x10);
    if (!hasPayload) continue;

    let payloadStart = offset + 4;
    if (hasAdaptation) {
      const adaptLen = bytes[payloadStart] ?? 0;
      payloadStart += 1 + adaptLen;
    }
    const packetEnd = offset + PACKET_SIZE;
    if (payloadStart >= packetEnd) continue;

    if (pid === 0) {
      // PAT
      let pos = payloadStart;
      if (pusi) pos += 1 + (bytes[pos] ?? 0);
      if (pos + 12 <= packetEnd) {
        const sectionLen =
          (((bytes[pos + 1] ?? 0) & 0x0f) << 8) | (bytes[pos + 2] ?? 0);
        const end = Math.min(packetEnd, pos + 3 + sectionLen - 4);
        for (let p = pos + 8; p + 4 <= end; p += 4) {
          const progNum = ((bytes[p] ?? 0) << 8) | (bytes[p + 1] ?? 0);
          if (progNum !== 0) {
            pmtPid = (((bytes[p + 2] ?? 0) & 0x1f) << 8) | (bytes[p + 3] ?? 0);
            break;
          }
        }
      }
      continue;
    }

    if (pid === pmtPid && pmtPid >= 0) {
      // PMT
      let pos = payloadStart;
      if (pusi) pos += 1 + (bytes[pos] ?? 0);
      if (pos + 12 <= packetEnd) {
        const sectionLen =
          (((bytes[pos + 1] ?? 0) & 0x0f) << 8) | (bytes[pos + 2] ?? 0);
        const progInfoLen =
          (((bytes[pos + 10] ?? 0) & 0x0f) << 8) | (bytes[pos + 11] ?? 0);
        const end = Math.min(packetEnd, pos + 3 + sectionLen - 4);
        let p = pos + 12 + progInfoLen;
        while (p + 5 <= end) {
          const streamType = bytes[p] ?? 0;
          const elemPid =
            (((bytes[p + 1] ?? 0) & 0x1f) << 8) | (bytes[p + 2] ?? 0);
          const esInfoLen =
            (((bytes[p + 3] ?? 0) & 0x0f) << 8) | (bytes[p + 4] ?? 0);
          if (streamType === 0x1b && videoPid < 0) videoPid = elemPid; // H.264
          if (streamType === 0x0f && audioPid < 0) audioPid = elemPid; // AAC ADTS
          p += 5 + esInfoLen;
        }
      }
      continue;
    }

    const payload = bytes.subarray(payloadStart, packetEnd);
    if (pid === videoPid && videoPid >= 0) {
      if (pusi) flushPes(currentVideoPes, videoPesList);
      currentVideoPes.push(payload);
    } else if (pid === audioPid && audioPid >= 0) {
      if (pusi) flushPes(currentAudioPes, audioPesList);
      currentAudioPes.push(payload);
    }
  }

  flushPes(currentVideoPes, videoPesList);
  flushPes(currentAudioPes, audioPesList);

  let sps: Uint8Array | undefined;
  let pps: Uint8Array | undefined;
  const videoSamples: TsVideoSample[] = [];

  for (const pes of videoPesList) {
    if (pes.length < 9 || pes[0] !== 0 || pes[1] !== 0 || pes[2] !== 1)
      continue;
    const ptsDtsFlags = (pes[7] ?? 0) & 0xc0;
    const pesHeaderLen = pes[8] ?? 0;
    const esStart = 9 + pesHeaderLen;
    if (esStart >= pes.length) continue;

    let pts = 0;
    let dts = 0;
    if (ptsDtsFlags === 0x80 && pes.length >= 14) {
      pts = parsePesTimestamp(pes, 9);
      dts = pts;
    } else if (ptsDtsFlags === 0xc0 && pes.length >= 19) {
      pts = parsePesTimestamp(pes, 9);
      dts = parsePesTimestamp(pes, 14);
    }

    const nalus = splitAnnexBNalus(pes.subarray(esStart));
    const frameNalus: Uint8Array[] = [];
    let isKeyframe = false;
    for (const nalu of nalus) {
      if (nalu.length === 0) continue;
      const naluType = (nalu[0] ?? 0) & 0x1f;
      if (naluType === 7) {
        sps = new Uint8Array(nalu);
      } else if (naluType === 8) {
        pps = new Uint8Array(nalu);
      } else if (naluType === 9) {
        // AUD - omit in AVCC sample payload
      } else {
        if (naluType === 5) isKeyframe = true;
        frameNalus.push(nalu);
      }
    }
    if (frameNalus.length === 0) continue;

    let sampleSize = 0;
    for (const n of frameNalus) sampleSize += 4 + n.byteLength;
    const avccSample = new Uint8Array(sampleSize);
    const view = new DataView(avccSample.buffer);
    let pos = 0;
    for (const n of frameNalus) {
      view.setUint32(pos, n.byteLength, false);
      avccSample.set(n, pos + 4);
      pos += 4 + n.byteLength;
    }
    videoSamples.push({ data: avccSample, pts, dts, isKeyframe });
  }

  let audioConfig: TsAudioTrackConfig | undefined;
  const audioSamples: TsAudioSample[] = [];

  for (const pes of audioPesList) {
    if (pes.length < 9 || pes[0] !== 0 || pes[1] !== 0 || pes[2] !== 1)
      continue;
    const ptsDtsFlags = (pes[7] ?? 0) & 0xc0;
    const pesHeaderLen = pes[8] ?? 0;
    const esStart = 9 + pesHeaderLen;
    if (esStart >= pes.length) continue;

    let basePts = 0;
    if ((ptsDtsFlags === 0x80 || ptsDtsFlags === 0xc0) && pes.length >= 14) {
      basePts = parsePesTimestamp(pes, 9);
    }

    const es = pes.subarray(esStart);
    let pos = 0;
    let frameIndex = 0;
    while (pos + 7 <= es.length) {
      if (es[pos] !== 0xff || ((es[pos + 1] ?? 0) & 0xf0) !== 0xf0) {
        pos++;
        continue;
      }
      const protectionAbsent = Boolean((es[pos + 1] ?? 0) & 0x01);
      const headerLen = protectionAbsent ? 7 : 9;
      const profile = (((es[pos + 2] ?? 0) >>> 6) & 0x03) + 1;
      const sampleRateIndex = ((es[pos + 2] ?? 0) >>> 2) & 0x0f;
      const channelConfig =
        (((es[pos + 2] ?? 0) & 0x01) << 2) |
        (((es[pos + 3] ?? 0) >>> 6) & 0x03);
      const frameLen =
        (((es[pos + 3] ?? 0) & 0x03) << 11) |
        ((es[pos + 4] ?? 0) << 3) |
        (((es[pos + 5] ?? 0) >>> 5) & 0x07);

      if (frameLen <= headerLen || pos + frameLen > es.length) break;
      const sampleRate = ADTS_SAMPLE_RATES[sampleRateIndex] ?? 44100;
      if (!audioConfig) {
        const asc0 = ((profile & 0x1f) << 3) | ((sampleRateIndex & 0x0e) >>> 1);
        const asc1 =
          ((sampleRateIndex & 0x01) << 7) | ((channelConfig & 0x0f) << 3);
        audioConfig = {
          profile,
          sampleRateIndex,
          sampleRate,
          channelConfig: channelConfig || 2,
          audioSpecificConfig: new Uint8Array([asc0, asc1]),
        };
      }
      const rawAac = new Uint8Array(
        es.subarray(pos + headerLen, pos + frameLen),
      );
      const frameDur90k = Math.round((1024 * 90000) / sampleRate);
      audioSamples.push({
        data: rawAac,
        pts: basePts + frameIndex * frameDur90k,
        duration: 1024,
      });
      pos += frameLen;
      frameIndex++;
    }
  }

  let videoConfig: TsVideoTrackConfig | undefined;
  if (sps && pps) {
    const dims = parseSpsDimensions(sps);
    videoConfig = { sps, pps, width: dims.width, height: dims.height };
  }

  return {
    videoConfig,
    audioConfig,
    videoSamples,
    audioSamples,
  };
}
