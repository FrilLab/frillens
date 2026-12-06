import {
  asciiBytes,
  concatBytes,
  createTrexBox,
  mergeInitSegments,
  mp4Box,
  mp4FullBox,
  rewriteFmp4Segment,
  writeInt32BE,
  writeUint16BE,
  writeUint32BE,
  writeUint64BE,
} from "./mp4-boxes";
import {
  demuxMpegTsSegment,
  type TsAudioSample,
  type TsAudioTrackConfig,
  type TsVideoSample,
  type TsVideoTrackConfig,
} from "./ts-demuxer";

export interface Fmp4Sample {
  data: Uint8Array;
  duration: number;
  ctsOffset?: number;
  isKeyframe: boolean;
}

function buildAvcCBox(sps: Uint8Array, pps: Uint8Array): Uint8Array {
  const profile = sps[1] ?? 0x64;
  const compat = sps[2] ?? 0x00;
  const level = sps[3] ?? 0x28;
  return mp4Box(
    "avcC",
    new Uint8Array([
      1, // configurationVersion
      profile,
      compat,
      level,
      0xff, // lengthSizeMinusOne = 3 (4-byte NALU lengths)
      0xe1, // numOfSequenceParameterSets = 1
    ]),
    writeUint16BE(sps.byteLength),
    sps,
    new Uint8Array([1]), // numOfPictureParameterSets = 1
    writeUint16BE(pps.byteLength),
    pps,
  );
}

function buildEsdsBox(audioSpecificConfig: Uint8Array): Uint8Array {
  const ascLen = audioSpecificConfig.byteLength;
  const decoderConfigLen = 13 + 2 + ascLen;
  const esDescLen = 3 + 2 + decoderConfigLen + 3;
  return mp4FullBox(
    "esds",
    0,
    0,
    new Uint8Array([
      0x03, // ES_DescrTag
      esDescLen,
      0x00,
      0x01, // ES_ID
      0x00, // flags
      0x04, // DecoderConfigDescrTag
      decoderConfigLen,
      0x40, // objectTypeIndication: MPEG-4 Audio
      0x15, // streamType: AudioStream
      0x00,
      0x00,
      0x00, // bufferSizeDB
      0x00,
      0x01,
      0xf4,
      0x00, // maxBitrate
      0x00,
      0x01,
      0xf4,
      0x00, // avgBitrate
      0x05, // DecSpecificInfoTag
      ascLen,
    ]),
    audioSpecificConfig,
    new Uint8Array([0x06, 0x01, 0x02]), // SLConfigDescriptor
  );
}

function identityMatrix(): Uint8Array {
  return concatBytes([
    writeUint32BE(0x00010000),
    writeUint32BE(0),
    writeUint32BE(0),
    writeUint32BE(0),
    writeUint32BE(0x00010000),
    writeUint32BE(0),
    writeUint32BE(0),
    writeUint32BE(0),
    writeUint32BE(0x40000000),
  ]);
}

function buildVideoTrak(
  trackId: number,
  config: TsVideoTrackConfig,
): Uint8Array {
  const tkhd = mp4FullBox(
    "tkhd",
    0,
    0x000003, // enabled + in_movie
    writeUint32BE(0), // creation
    writeUint32BE(0), // modification
    writeUint32BE(trackId),
    writeUint32BE(0), // reserved
    writeUint32BE(0), // duration
    new Uint8Array(8), // reserved
    writeUint16BE(0), // layer
    writeUint16BE(0), // alternate_group
    writeUint16BE(0), // volume
    writeUint16BE(0), // reserved
    identityMatrix(),
    writeUint32BE(config.width << 16),
    writeUint32BE(config.height << 16),
  );

  const mdhd = mp4FullBox(
    "mdhd",
    0,
    0,
    writeUint32BE(0),
    writeUint32BE(0),
    writeUint32BE(90000), // timescale
    writeUint32BE(0), // duration
    writeUint16BE(0x55c4), // 'und'
    writeUint16BE(0),
  );

  const hdlr = mp4FullBox(
    "hdlr",
    0,
    0,
    writeUint32BE(0),
    asciiBytes("vide"),
    new Uint8Array(12),
    asciiBytes("VideoHandler\0"),
  );

  const vmhd = mp4FullBox("vmhd", 0, 1, new Uint8Array(8));
  const dref = mp4FullBox(
    "dref",
    0,
    0,
    writeUint32BE(1),
    mp4FullBox("url ", 0, 1),
  );
  const dinf = mp4Box("dinf", dref);

  const avc1 = mp4Box(
    "avc1",
    new Uint8Array(6), // reserved
    writeUint16BE(1), // data_reference_index
    new Uint8Array(16), // pre_defined + reserved
    writeUint16BE(config.width),
    writeUint16BE(config.height),
    writeUint32BE(0x00480000), // horizresolution 72 dpi
    writeUint32BE(0x00480000), // vertresolution 72 dpi
    writeUint32BE(0), // reserved
    writeUint16BE(1), // frame_count
    new Uint8Array(32), // compressorname
    writeUint16BE(0x0018), // depth
    writeUint16BE(0xffff), // pre_defined
    buildAvcCBox(config.sps, config.pps),
  );

  const stsd = mp4FullBox("stsd", 0, 0, writeUint32BE(1), avc1);
  const stts = mp4FullBox("stts", 0, 0, writeUint32BE(0));
  const stsc = mp4FullBox("stsc", 0, 0, writeUint32BE(0));
  const stsz = mp4FullBox("stsz", 0, 0, writeUint32BE(0), writeUint32BE(0));
  const stco = mp4FullBox("stco", 0, 0, writeUint32BE(0));
  const stbl = mp4Box("stbl", stsd, stts, stsc, stsz, stco);
  const minf = mp4Box("minf", vmhd, dinf, stbl);
  const mdia = mp4Box("mdia", mdhd, hdlr, minf);

  return mp4Box("trak", tkhd, mdia);
}

function buildAudioTrak(
  trackId: number,
  config: TsAudioTrackConfig,
): Uint8Array {
  const tkhd = mp4FullBox(
    "tkhd",
    0,
    0x000003,
    writeUint32BE(0),
    writeUint32BE(0),
    writeUint32BE(trackId),
    writeUint32BE(0),
    writeUint32BE(0),
    new Uint8Array(8),
    writeUint16BE(0),
    writeUint16BE(1), // alternate_group
    writeUint16BE(0x0100), // volume 1.0
    writeUint16BE(0),
    identityMatrix(),
    writeUint32BE(0),
    writeUint32BE(0),
  );

  const mdhd = mp4FullBox(
    "mdhd",
    0,
    0,
    writeUint32BE(0),
    writeUint32BE(0),
    writeUint32BE(config.sampleRate),
    writeUint32BE(0),
    writeUint16BE(0x55c4),
    writeUint16BE(0),
  );

  const hdlr = mp4FullBox(
    "hdlr",
    0,
    0,
    writeUint32BE(0),
    asciiBytes("soun"),
    new Uint8Array(12),
    asciiBytes("SoundHandler\0"),
  );

  const smhd = mp4FullBox("smhd", 0, 0, new Uint8Array(4));
  const dref = mp4FullBox(
    "dref",
    0,
    0,
    writeUint32BE(1),
    mp4FullBox("url ", 0, 1),
  );
  const dinf = mp4Box("dinf", dref);

  const mp4a = mp4Box(
    "mp4a",
    new Uint8Array(6),
    writeUint16BE(1),
    new Uint8Array(8),
    writeUint16BE(config.channelConfig),
    writeUint16BE(16), // sampleSize
    new Uint8Array(4),
    writeUint32BE(config.sampleRate << 16),
    buildEsdsBox(config.audioSpecificConfig),
  );

  const stsd = mp4FullBox("stsd", 0, 0, writeUint32BE(1), mp4a);
  const stts = mp4FullBox("stts", 0, 0, writeUint32BE(0));
  const stsc = mp4FullBox("stsc", 0, 0, writeUint32BE(0));
  const stsz = mp4FullBox("stsz", 0, 0, writeUint32BE(0), writeUint32BE(0));
  const stco = mp4FullBox("stco", 0, 0, writeUint32BE(0));
  const stbl = mp4Box("stbl", stsd, stts, stsc, stsz, stco);
  const minf = mp4Box("minf", smhd, dinf, stbl);
  const mdia = mp4Box("mdia", mdhd, hdlr, minf);

  return mp4Box("trak", tkhd, mdia);
}

/**
 * Builds an ISO BMFF fMP4 initialization segment (ftyp + moov) from H.264/AAC configs.
 */
export function buildFmp4InitSegment(
  videoConfig?: TsVideoTrackConfig,
  audioConfig?: TsAudioTrackConfig,
): Uint8Array {
  const ftyp = mp4Box(
    "ftyp",
    asciiBytes("isom"),
    writeUint32BE(0x200),
    asciiBytes("isomiso5iso6mp41"),
  );

  const traks: Uint8Array[] = [];
  const trexs: Uint8Array[] = [];
  let nextTrackId = 1;

  if (videoConfig) {
    traks.push(buildVideoTrak(nextTrackId, videoConfig));
    trexs.push(createTrexBox(nextTrackId));
    nextTrackId++;
  }
  if (audioConfig) {
    traks.push(buildAudioTrak(nextTrackId, audioConfig));
    trexs.push(createTrexBox(nextTrackId));
    nextTrackId++;
  }

  const mvhd = mp4FullBox(
    "mvhd",
    0,
    0,
    writeUint32BE(0), // creation
    writeUint32BE(0), // modification
    writeUint32BE(1000), // timescale
    writeUint32BE(0), // duration (fragmented)
    writeUint32BE(0x00010000), // rate 1.0
    writeUint16BE(0x0100), // volume 1.0
    new Uint8Array(10), // reserved
    identityMatrix(),
    new Uint8Array(24), // pre_defined
    writeUint32BE(nextTrackId),
  );

  const mvex = mp4Box("mvex", ...trexs);
  const moov = mp4Box("moov", mvhd, ...traks, mvex);
  return concatBytes([ftyp, moov]);
}

/**
 * Builds a single-track fMP4 media fragment (moof + mdat) with exact trun data_offset.
 */
export function buildFmp4MediaFragment(
  sequenceNumber: number,
  trackId: number,
  baseDecodeTime: number,
  samples: readonly Fmp4Sample[],
  isVideo: boolean,
): Uint8Array {
  if (samples.length === 0) return new Uint8Array(0);

  const mfhd = mp4FullBox("mfhd", 0, 0, writeUint32BE(sequenceNumber));
  // tfhd flags: 0x020000 = default-base-is-moof
  const tfhd = mp4FullBox("tfhd", 0, 0x020000, writeUint32BE(trackId));
  // tfdt version 1 (64-bit baseMediaDecodeTime)
  const tfdt = mp4FullBox(
    "tfdt",
    1,
    0,
    writeUint64BE(Math.max(0, Math.round(baseDecodeTime))),
  );

  const hasCts = isVideo && samples.some((s) => (s.ctsOffset ?? 0) !== 0);
  // trun flags: data_offset (0x01) + duration (0x100) + size (0x200) + flags (0x400) + optional cto (0x800)
  const trunFlags = 0x000701 | (hasCts ? 0x000800 : 0);
  const trunEntries: Uint8Array[] = [];
  let mdatPayloadBytes = 0;

  for (const s of samples) {
    mdatPayloadBytes += s.data.byteLength;
    const sampleFlags = isVideo
      ? s.isKeyframe
        ? 0x02000000 // depends_on = 2 (I-frame), is_non_sync = 0
        : 0x01010000 // depends_on = 1, is_non_sync = 1
      : 0x02000000;
    trunEntries.push(
      writeUint32BE(Math.max(1, Math.round(s.duration))),
      writeUint32BE(s.data.byteLength),
      writeUint32BE(sampleFlags),
    );
    if (hasCts) {
      trunEntries.push(writeInt32BE(Math.round(s.ctsOffset ?? 0)));
    }
  }

  // First build trun with placeholder data_offset = 0 to measure exact moof size
  const trunPlaceholder = mp4FullBox(
    "trun",
    hasCts ? 1 : 0,
    trunFlags,
    writeUint32BE(samples.length),
    writeInt32BE(0), // placeholder data_offset
    ...trunEntries,
  );
  const trafMeasure = mp4Box("traf", tfhd, tfdt, trunPlaceholder);
  const moofSize = 8 + mfhd.byteLength + trafMeasure.byteLength;
  const dataOffset = moofSize + 8; // 8-byte mdat header

  // Rebuild trun with exact data_offset
  const trun = mp4FullBox(
    "trun",
    hasCts ? 1 : 0,
    trunFlags,
    writeUint32BE(samples.length),
    writeInt32BE(dataOffset),
    ...trunEntries,
  );
  const traf = mp4Box("traf", tfhd, tfdt, trun);
  const moof = mp4Box("moof", mfhd, traf);

  const mdat = new Uint8Array(8 + mdatPayloadBytes);
  const mdatView = new DataView(mdat.buffer);
  mdatView.setUint32(0, mdat.byteLength, false);
  mdat[4] = 0x6d; // 'm'
  mdat[5] = 0x64; // 'd'
  mdat[6] = 0x61; // 'a'
  mdat[7] = 0x74; // 't'
  let pos = 8;
  for (const s of samples) {
    mdat.set(s.data, pos);
    pos += s.data.byteLength;
  }

  return concatBytes([moof, mdat]);
}

/**
 * Stateful, O(1)-memory incremental MPEG-TS to fMP4 transmuxer.
 * Emits an initialization segment once codec configs are discovered, then
 * emits properly timed moof+mdat fragments for every incoming TS segment.
 */
export class IncrementalTsToFmp4Muxer {
  private initEmitted = false;
  private videoConfig?: TsVideoTrackConfig;
  private audioConfig?: TsAudioTrackConfig;
  private videoTrackId = 0;
  private audioTrackId = 0;
  private seqNum = 1;
  private videoBaseDts: number | undefined;
  private videoCursor = 0;
  private audioBasePts: number | undefined;
  private audioCursor = 0;
  private readonly audioOnly: boolean;
  private readonly videoOnly: boolean;

  constructor(options?: {
    audioOnly?: boolean | undefined;
    videoOnly?: boolean | undefined;
  }) {
    this.audioOnly = Boolean(options?.audioOnly);
    this.videoOnly = Boolean(options?.videoOnly);
  }

  pushSegment(tsBytes: Uint8Array, discontinuity = false): Uint8Array[] {
    const demuxed = demuxMpegTsSegment(tsBytes);
    const chunks: Uint8Array[] = [];

    if (!this.audioOnly && demuxed.videoConfig && !this.videoConfig) {
      this.videoConfig = demuxed.videoConfig;
    }
    if (!this.videoOnly && demuxed.audioConfig && !this.audioConfig) {
      this.audioConfig = demuxed.audioConfig;
    }

    if (!this.initEmitted) {
      const hasVideo = Boolean(this.videoConfig && !this.audioOnly);
      const hasAudio = Boolean(this.audioConfig && !this.videoOnly);
      if (!hasVideo && !hasAudio) return chunks;
      let nextId = 1;
      if (hasVideo) this.videoTrackId = nextId++;
      if (hasAudio) this.audioTrackId = nextId++;
      chunks.push(
        buildFmp4InitSegment(
          hasVideo ? this.videoConfig : undefined,
          hasAudio ? this.audioConfig : undefined,
        ),
      );
      this.initEmitted = true;
    }

    if (discontinuity) {
      this.videoBaseDts = undefined;
      this.audioBasePts = undefined;
    }

    if (this.videoTrackId > 0 && demuxed.videoSamples.length > 0) {
      const vSamples = this.convertVideoSamples(demuxed.videoSamples);
      const frag = buildFmp4MediaFragment(
        this.seqNum++,
        this.videoTrackId,
        this.videoCursor,
        vSamples,
        true,
      );
      for (const s of vSamples) this.videoCursor += s.duration;
      chunks.push(frag);
    }

    if (
      this.audioTrackId > 0 &&
      demuxed.audioSamples.length > 0 &&
      this.audioConfig
    ) {
      const aSamples = this.convertAudioSamples(demuxed.audioSamples);
      const frag = buildFmp4MediaFragment(
        this.seqNum++,
        this.audioTrackId,
        this.audioCursor,
        aSamples,
        false,
      );
      for (const s of aSamples) this.audioCursor += s.duration;
      chunks.push(frag);
    }

    return chunks;
  }

  private convertVideoSamples(samples: TsVideoSample[]): Fmp4Sample[] {
    if (this.videoBaseDts === undefined && samples[0]) {
      this.videoBaseDts = samples[0].dts;
    }
    const defaultDur =
      samples.length >= 2
        ? Math.max(1, (samples[1]?.dts ?? 0) - (samples[0]?.dts ?? 0))
        : 3000; // 30fps at 90kHz fallback
    return samples.map((s, idx) => {
      const next = samples[idx + 1];
      const dur = next ? Math.max(1, next.dts - s.dts) : defaultDur;
      return {
        data: s.data,
        duration: dur,
        ctsOffset: s.pts - s.dts,
        isKeyframe: s.isKeyframe,
      };
    });
  }

  private convertAudioSamples(samples: TsAudioSample[]): Fmp4Sample[] {
    if (this.audioBasePts === undefined && samples[0]) {
      this.audioBasePts = samples[0].pts;
    }
    return samples.map((s) => ({
      data: s.data,
      duration: s.duration,
      isKeyframe: true,
    }));
  }
}

/**
 * Stateful, O(1)-memory incremental fMP4/CMAF muxer for combining separate
 * DASH or HLS video + audio fMP4 streams into one playable MP4 file.
 */
export class IncrementalFmp4AvMuxer {
  private seqNum = 1;
  private videoCursor = 0;
  private audioCursor = 0;
  private videoTrackId = 1;
  private audioTrackId = 2;
  private hasAudio = false;

  initSingleTrack(initSegment: Uint8Array): Uint8Array {
    this.hasAudio = false;
    this.videoTrackId = 1;
    return initSegment;
  }

  initDualTrack(videoInit: Uint8Array, audioInit: Uint8Array): Uint8Array {
    const merged = mergeInitSegments(videoInit, audioInit);
    this.hasAudio = true;
    this.videoTrackId = 1;
    this.audioTrackId = 2;
    return merged.initBytes;
  }

  pushVideoSegment(bytes: Uint8Array, discontinuity = false): Uint8Array {
    const tfdtOffset = discontinuity ? this.videoCursor : 0;
    const rewritten = rewriteFmp4Segment(bytes, {
      sequenceNumber: this.seqNum++,
      ...(this.hasAudio ? { trackId: this.videoTrackId } : {}),
      tfdtOffset,
    });
    if (rewritten.endDecodeTime !== undefined) {
      this.videoCursor = rewritten.endDecodeTime;
    }
    return rewritten.bytes;
  }

  pushAudioSegment(bytes: Uint8Array, discontinuity = false): Uint8Array {
    if (!this.hasAudio) {
      return this.pushVideoSegment(bytes, discontinuity);
    }
    const tfdtOffset = discontinuity ? this.audioCursor : 0;
    const rewritten = rewriteFmp4Segment(bytes, {
      sequenceNumber: this.seqNum++,
      trackId: this.audioTrackId,
      tfdtOffset,
    });
    if (rewritten.endDecodeTime !== undefined) {
      this.audioCursor = rewritten.endDecodeTime;
    }
    return rewritten.bytes;
  }
}
