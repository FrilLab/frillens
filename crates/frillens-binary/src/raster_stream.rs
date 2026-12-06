use crate::Status;

const MAX_RASTER_BYTES: u64 = 512 * 1024 * 1024;
const MAX_DIMENSION: u32 = 16_384;
const MAX_CHUNKS: u32 = 65_536;
const MAX_FRAMES: u32 = 10_000;
const MAX_AVIF_META: usize = 512 * 1024;

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct RasterStreamMeta {
    pub width: u32,
    pub height: u32,
    pub frames: u32,
    pub bit_depth: u8,
    pub alpha: Option<bool>,
    pub decoded_bytes_estimate: u64,
}

impl RasterStreamMeta {
    fn compute_estimate(&mut self) {
        let pixels = u64::from(self.width).saturating_mul(u64::from(self.height));
        let channels = 4u64;
        let bytes_per_channel = if self.bit_depth > 8 { 2u64 } else { 1u64 };
        let frames = u64::from(self.frames.max(1));
        self.decoded_bytes_estimate = pixels
            .saturating_mul(channels)
            .saturating_mul(bytes_per_channel)
            .saturating_mul(frames);
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RasterFormat {
    Png,
    Jpeg,
    Webp,
    Gif,
    Avif,
}

impl RasterFormat {
    pub fn from_code(code: u8) -> Option<Self> {
        match code {
            0 => Some(Self::Png),
            1 => Some(Self::Jpeg),
            2 => Some(Self::Webp),
            3 => Some(Self::Gif),
            4 => Some(Self::Avif),
            _ => None,
        }
    }
}

pub struct RasterStreamValidator {
    inner: InnerValidator,
    meta: RasterStreamMeta,
    total_bytes: u64,
    failed: Option<Status>,
}

enum InnerValidator {
    Png(PngState),
    Jpeg(JpegState),
    Webp(WebpState),
    Gif(GifState),
    Avif(AvifState),
}

impl RasterStreamValidator {
    pub fn new(format: RasterFormat) -> Self {
        let inner = match format {
            RasterFormat::Png => InnerValidator::Png(PngState::default()),
            RasterFormat::Jpeg => InnerValidator::Jpeg(JpegState::default()),
            RasterFormat::Webp => InnerValidator::Webp(WebpState::default()),
            RasterFormat::Gif => InnerValidator::Gif(GifState::default()),
            RasterFormat::Avif => InnerValidator::Avif(AvifState::default()),
        };
        Self {
            inner,
            meta: RasterStreamMeta::default(),
            total_bytes: 0,
            failed: None,
        }
    }

    pub fn push(&mut self, chunk: &[u8]) -> Result<(), Status> {
        if let Some(status) = self.failed {
            return Err(status);
        }
        self.total_bytes = self
            .total_bytes
            .checked_add(chunk.len() as u64)
            .ok_or(Status::Limit)?;
        if self.total_bytes > MAX_RASTER_BYTES {
            self.failed = Some(Status::Limit);
            return Err(Status::Limit);
        }
        let result = match &mut self.inner {
            InnerValidator::Png(state) => state.push(chunk, &mut self.meta),
            InnerValidator::Jpeg(state) => state.push(chunk, &mut self.meta),
            InnerValidator::Webp(state) => state.push(chunk, &mut self.meta),
            InnerValidator::Gif(state) => state.push(chunk, &mut self.meta),
            InnerValidator::Avif(state) => state.push(chunk, &mut self.meta),
        };
        if let Err(status) = result {
            self.failed = Some(status);
        }
        result
    }

    pub fn finish(&mut self) -> Status {
        if let Some(status) = self.failed {
            return status;
        }
        let status = match &mut self.inner {
            InnerValidator::Png(state) => state.finish(&mut self.meta),
            InnerValidator::Jpeg(state) => state.finish(&mut self.meta),
            InnerValidator::Webp(state) => state.finish(&mut self.meta, self.total_bytes),
            InnerValidator::Gif(state) => state.finish(&mut self.meta),
            InnerValidator::Avif(state) => state.finish(&mut self.meta),
        };
        if status == Status::Valid {
            self.meta.compute_estimate();
        }
        status
    }

    pub fn meta(&self) -> &RasterStreamMeta {
        &self.meta
    }
}

// --- PNG / APNG ---

#[derive(Default)]
struct PngState {
    phase: PngPhase,
    buf: Vec<u8>,
    skip_remaining: u64,
    chunks: u32,
    saw_ihdr: bool,
    saw_idat: bool,
    saw_iend: bool,
    current_type: [u8; 4],
    current_len: u32,
}

#[derive(Default, PartialEq, Eq)]
enum PngPhase {
    #[default]
    Signature,
    ChunkHeader,
    ChunkPayloadCapture,
    ChunkPayloadSkip,
    Done,
}

impl PngState {
    fn push(&mut self, mut input: &[u8], meta: &mut RasterStreamMeta) -> Result<(), Status> {
        while !input.is_empty() {
            match self.phase {
                PngPhase::Signature => {
                    let need = 8 - self.buf.len();
                    let take = need.min(input.len());
                    self.buf.extend_from_slice(&input[..take]);
                    input = &input[take..];
                    if self.buf.len() == 8 {
                        if self.buf.as_slice() != b"\x89PNG\r\n\x1a\n" {
                            return Err(Status::Invalid);
                        }
                        self.buf.clear();
                        self.phase = PngPhase::ChunkHeader;
                    }
                }
                PngPhase::ChunkHeader => {
                    let need = 8 - self.buf.len();
                    let take = need.min(input.len());
                    self.buf.extend_from_slice(&input[..take]);
                    input = &input[take..];
                    if self.buf.len() == 8 {
                        self.chunks = self.chunks.checked_add(1).ok_or(Status::Limit)?;
                        if self.chunks > MAX_CHUNKS {
                            return Err(Status::Limit);
                        }
                        let len = u32::from_be_bytes(self.buf[0..4].try_into().unwrap());
                        if len > 0x7fff_ffff {
                            return Err(Status::Invalid);
                        }
                        let ctype: [u8; 4] = self.buf[4..8].try_into().unwrap();
                        if !ctype.iter().all(|b| b.is_ascii_alphabetic()) {
                            return Err(Status::Invalid);
                        }
                        self.current_len = len;
                        self.current_type = ctype;
                        self.buf.clear();
                        if !self.saw_ihdr {
                            if &ctype != b"IHDR" || len != 13 {
                                return Err(Status::Invalid);
                            }
                            self.phase = PngPhase::ChunkPayloadCapture;
                        } else if &ctype == b"acTL" && len == 8 {
                            self.phase = PngPhase::ChunkPayloadCapture;
                        } else {
                            if &ctype == b"IDAT" {
                                self.saw_idat = true;
                            } else if &ctype == b"tRNS" && len > 0 {
                                meta.alpha = Some(true);
                            } else if &ctype == b"IEND" {
                                if len != 0 {
                                    return Err(Status::Invalid);
                                }
                                self.saw_iend = true;
                            }
                            // Skip payload + 4-byte CRC
                            self.skip_remaining = u64::from(len) + 4;
                            self.phase = PngPhase::ChunkPayloadSkip;
                        }
                    }
                }
                PngPhase::ChunkPayloadCapture => {
                    let total = (self.current_len as usize) + 4;
                    let need = total - self.buf.len();
                    let take = need.min(input.len());
                    self.buf.extend_from_slice(&input[..take]);
                    input = &input[take..];
                    if self.buf.len() == total {
                        if &self.current_type == b"IHDR" {
                            let width = u32::from_be_bytes(self.buf[0..4].try_into().unwrap());
                            let height = u32::from_be_bytes(self.buf[4..8].try_into().unwrap());
                            let bit_depth = self.buf[8];
                            let color = self.buf[9];
                            if width == 0
                                || height == 0
                                || width > MAX_DIMENSION
                                || height > MAX_DIMENSION
                                || !matches!(bit_depth, 1 | 2 | 4 | 8 | 16)
                                || !matches!(color, 0 | 2 | 3 | 4 | 6)
                            {
                                return Err(Status::Invalid);
                            }
                            meta.width = width;
                            meta.height = height;
                            meta.bit_depth = bit_depth;
                            meta.alpha = Some(matches!(color, 4 | 6));
                            meta.frames = 1;
                            self.saw_ihdr = true;
                        } else if &self.current_type == b"acTL" {
                            let frames = u32::from_be_bytes(self.buf[0..4].try_into().unwrap());
                            if frames == 0 || frames > MAX_FRAMES {
                                return Err(Status::Invalid);
                            }
                            meta.frames = frames;
                        }
                        self.buf.clear();
                        self.phase = PngPhase::ChunkHeader;
                    }
                }
                PngPhase::ChunkPayloadSkip => {
                    let take = (self.skip_remaining as usize).min(input.len());
                    self.skip_remaining -= take as u64;
                    input = &input[take..];
                    if self.skip_remaining == 0 {
                        self.phase = if self.saw_iend {
                            PngPhase::Done
                        } else {
                            PngPhase::ChunkHeader
                        };
                    }
                }
                PngPhase::Done => {
                    // Reject trailing bytes after IEND
                    return Err(Status::Invalid);
                }
            }
        }
        Ok(())
    }

    fn finish(&mut self, meta: &mut RasterStreamMeta) -> Status {
        if self.phase == PngPhase::Done && self.saw_ihdr && self.saw_idat && self.saw_iend {
            meta.compute_estimate();
            Status::Valid
        } else {
            Status::Incomplete
        }
    }
}

// --- JPEG ---

#[derive(Default)]
struct JpegState {
    phase: JpegPhase,
    buf: Vec<u8>,
    skip_remaining: usize,
    markers: u32,
    saw_sof: bool,
    saw_sos: bool,
    saw_eoi: bool,
    current_marker: u8,
    entropy_ff: bool,
}

#[derive(Default, PartialEq, Eq)]
enum JpegPhase {
    #[default]
    Soi,
    SeekMarker,
    MarkerByte,
    SegmentLen,
    SegmentSofCapture,
    SegmentSkip,
    EntropyScan,
    Done,
}

impl JpegState {
    fn push(&mut self, mut input: &[u8], meta: &mut RasterStreamMeta) -> Result<(), Status> {
        while !input.is_empty() {
            match self.phase {
                JpegPhase::Soi => {
                    let need = 2 - self.buf.len();
                    let take = need.min(input.len());
                    self.buf.extend_from_slice(&input[..take]);
                    input = &input[take..];
                    if self.buf.len() == 2 {
                        if self.buf[0] != 0xff || self.buf[1] != 0xd8 {
                            return Err(Status::Invalid);
                        }
                        self.buf.clear();
                        self.phase = JpegPhase::SeekMarker;
                    }
                }
                JpegPhase::SeekMarker => {
                    let b = input[0];
                    input = &input[1..];
                    if b != 0xff {
                        return Err(Status::Invalid);
                    }
                    self.phase = JpegPhase::MarkerByte;
                }
                JpegPhase::MarkerByte => {
                    let b = input[0];
                    input = &input[1..];
                    if b == 0xff {
                        continue; // fill byte
                    }
                    if b == 0x00 {
                        return Err(Status::Invalid);
                    }
                    self.markers = self.markers.checked_add(1).ok_or(Status::Limit)?;
                    if self.markers > 4096 {
                        return Err(Status::Limit);
                    }
                    self.current_marker = b;
                    match b {
                        0xd9 => {
                            self.saw_eoi = true;
                            self.phase = JpegPhase::Done;
                        }
                        0x01 | 0xd0..=0xd7 => {
                            self.phase = JpegPhase::SeekMarker;
                        }
                        _ => {
                            self.buf.clear();
                            self.phase = JpegPhase::SegmentLen;
                        }
                    }
                }
                JpegPhase::SegmentLen => {
                    let need = 2 - self.buf.len();
                    let take = need.min(input.len());
                    self.buf.extend_from_slice(&input[..take]);
                    input = &input[take..];
                    if self.buf.len() == 2 {
                        let len = u16::from_be_bytes([self.buf[0], self.buf[1]]) as usize;
                        if len < 2 {
                            return Err(Status::Invalid);
                        }
                        self.buf.clear();
                        let payload_len = len - 2;
                        let is_sof = matches!(
                            self.current_marker,
                            0xc0..=0xc3 | 0xc5..=0xc7 | 0xc9..=0xcb | 0xcd..=0xcf
                        );
                        if is_sof && !self.saw_sof {
                            if payload_len < 6 {
                                return Err(Status::Invalid);
                            }
                            self.skip_remaining = payload_len;
                            self.phase = JpegPhase::SegmentSofCapture;
                        } else {
                            self.skip_remaining = payload_len;
                            self.phase = JpegPhase::SegmentSkip;
                            if self.skip_remaining == 0 {
                                self.after_segment();
                            }
                        }
                    }
                }
                JpegPhase::SegmentSofCapture => {
                    let capture = 6usize.saturating_sub(self.buf.len());
                    if capture > 0 {
                        let take = capture.min(input.len());
                        self.buf.extend_from_slice(&input[..take]);
                        input = &input[take..];
                        self.skip_remaining -= take;
                        if self.buf.len() == 6 {
                            let bit_depth = self.buf[0];
                            let height = u16::from_be_bytes([self.buf[1], self.buf[2]]) as u32;
                            let width = u16::from_be_bytes([self.buf[3], self.buf[4]]) as u32;
                            if width == 0
                                || height == 0
                                || width > MAX_DIMENSION
                                || height > MAX_DIMENSION
                                || bit_depth == 0
                            {
                                return Err(Status::Invalid);
                            }
                            meta.width = width;
                            meta.height = height;
                            meta.bit_depth = bit_depth;
                            meta.alpha = Some(false);
                            meta.frames = 1;
                            self.saw_sof = true;
                            self.buf.clear();
                            self.phase = JpegPhase::SegmentSkip;
                            if self.skip_remaining == 0 {
                                self.after_segment();
                            }
                        }
                    }
                }
                JpegPhase::SegmentSkip => {
                    let take = self.skip_remaining.min(input.len());
                    self.skip_remaining -= take;
                    input = &input[take..];
                    if self.skip_remaining == 0 {
                        self.after_segment();
                    }
                }
                JpegPhase::EntropyScan => {
                    // Scan entropy-coded bytes until a real marker (not 0x00 stuffing or RST0..7)
                    let mut idx = 0;
                    while idx < input.len() {
                        let b = input[idx];
                        idx += 1;
                        if self.entropy_ff {
                            if b == 0xff {
                                continue;
                            }
                            self.entropy_ff = false;
                            if b == 0x00 || matches!(b, 0xd0..=0xd7) {
                                continue;
                            }
                            // Real marker found!
                            self.markers = self.markers.checked_add(1).ok_or(Status::Limit)?;
                            if self.markers > 4096 {
                                return Err(Status::Limit);
                            }
                            self.current_marker = b;
                            if b == 0xd9 {
                                self.saw_eoi = true;
                                self.phase = JpegPhase::Done;
                            } else {
                                self.buf.clear();
                                self.phase = JpegPhase::SegmentLen;
                            }
                            break;
                        } else if b == 0xff {
                            self.entropy_ff = true;
                        }
                    }
                    input = &input[idx..];
                }
                JpegPhase::Done => {
                    // Allow harmless trailing padding or reject unexpected large garbage;
                    // standard JPEG ends at EOI.
                    return Ok(());
                }
            }
        }
        Ok(())
    }

    fn after_segment(&mut self) {
        if self.current_marker == 0xda {
            self.saw_sos = true;
            self.entropy_ff = false;
            self.phase = JpegPhase::EntropyScan;
        } else {
            self.phase = JpegPhase::SeekMarker;
        }
    }

    fn finish(&mut self, meta: &mut RasterStreamMeta) -> Status {
        if self.saw_sof && self.saw_sos && self.saw_eoi {
            meta.compute_estimate();
            Status::Valid
        } else {
            Status::Incomplete
        }
    }
}

// --- WebP ---

#[derive(Default)]
struct WebpState {
    phase: WebpPhase,
    buf: Vec<u8>,
    declared_total: u64,
    skip_remaining: u64,
    chunks: u32,
    current_fourcc: [u8; 4],
    current_len: u32,
    capture_len: usize,
    saw_image: bool,
    anmf_frames: u32,
}

#[derive(Default, PartialEq, Eq)]
enum WebpPhase {
    #[default]
    RiffHeader,
    ChunkHeader,
    ChunkCapture,
    ChunkSkip,
}

impl WebpState {
    fn push(&mut self, mut input: &[u8], meta: &mut RasterStreamMeta) -> Result<(), Status> {
        while !input.is_empty() {
            match self.phase {
                WebpPhase::RiffHeader => {
                    let need = 12 - self.buf.len();
                    let take = need.min(input.len());
                    self.buf.extend_from_slice(&input[..take]);
                    input = &input[take..];
                    if self.buf.len() == 12 {
                        if &self.buf[0..4] != b"RIFF" || &self.buf[8..12] != b"WEBP" {
                            return Err(Status::Invalid);
                        }
                        let riff_len = u32::from_le_bytes(self.buf[4..8].try_into().unwrap());
                        let total = u64::from(riff_len).checked_add(8).ok_or(Status::Limit)?;
                        if !(20..=MAX_RASTER_BYTES).contains(&total) {
                            return Err(Status::Invalid);
                        }
                        self.declared_total = total;
                        self.buf.clear();
                        self.phase = WebpPhase::ChunkHeader;
                    }
                }
                WebpPhase::ChunkHeader => {
                    let need = 8 - self.buf.len();
                    let take = need.min(input.len());
                    self.buf.extend_from_slice(&input[..take]);
                    input = &input[take..];
                    if self.buf.len() == 8 {
                        self.chunks = self.chunks.checked_add(1).ok_or(Status::Limit)?;
                        if self.chunks > MAX_CHUNKS {
                            return Err(Status::Limit);
                        }
                        let fourcc: [u8; 4] = self.buf[0..4].try_into().unwrap();
                        let len = u32::from_le_bytes(self.buf[4..8].try_into().unwrap());
                        let padded = u64::from(len) + u64::from(len & 1);
                        self.current_fourcc = fourcc;
                        self.current_len = len;
                        self.buf.clear();
                        if &fourcc == b"ANMF" {
                            self.anmf_frames =
                                self.anmf_frames.checked_add(1).ok_or(Status::Limit)?;
                            if self.anmf_frames > MAX_FRAMES {
                                return Err(Status::Limit);
                            }
                        }
                        let cap = match &fourcc {
                            b"VP8X" if len >= 10 => 10,
                            b"VP8L" if len >= 5 => 5,
                            b"VP8 " if len >= 10 => 10,
                            _ => 0,
                        };
                        if cap > 0 && !self.saw_image {
                            self.capture_len = cap;
                            self.skip_remaining = padded - (cap as u64);
                            self.phase = WebpPhase::ChunkCapture;
                        } else {
                            self.skip_remaining = padded;
                            self.phase = if padded == 0 {
                                WebpPhase::ChunkHeader
                            } else {
                                WebpPhase::ChunkSkip
                            };
                        }
                    }
                }
                WebpPhase::ChunkCapture => {
                    let need = self.capture_len - self.buf.len();
                    let take = need.min(input.len());
                    self.buf.extend_from_slice(&input[..take]);
                    input = &input[take..];
                    if self.buf.len() == self.capture_len {
                        match &self.current_fourcc {
                            b"VP8X" => {
                                let w = 1
                                    + (u32::from(self.buf[4])
                                        | (u32::from(self.buf[5]) << 8)
                                        | (u32::from(self.buf[6]) << 16));
                                let h = 1
                                    + (u32::from(self.buf[7])
                                        | (u32::from(self.buf[8]) << 8)
                                        | (u32::from(self.buf[9]) << 16));
                                if w > MAX_DIMENSION || h > MAX_DIMENSION {
                                    return Err(Status::Invalid);
                                }
                                meta.width = w;
                                meta.height = h;
                                meta.bit_depth = 8;
                                meta.alpha = Some((self.buf[0] & 0x10) != 0);
                                self.saw_image = true;
                            }
                            b"VP8L" => {
                                if self.buf[0] != 0x2f {
                                    return Err(Status::Invalid);
                                }
                                let bits = u32::from_le_bytes(self.buf[1..5].try_into().unwrap());
                                let w = (bits & 0x3fff) + 1;
                                let h = ((bits >> 14) & 0x3fff) + 1;
                                if w > MAX_DIMENSION || h > MAX_DIMENSION {
                                    return Err(Status::Invalid);
                                }
                                meta.width = w;
                                meta.height = h;
                                meta.bit_depth = 8;
                                meta.alpha = Some(((bits >> 28) & 1) != 0);
                                self.saw_image = true;
                            }
                            b"VP8 " => {
                                if &self.buf[3..6] != b"\x9d\x01\x2a" {
                                    return Err(Status::Invalid);
                                }
                                let w = u32::from(
                                    u16::from_le_bytes([self.buf[6], self.buf[7]]) & 0x3fff,
                                );
                                let h = u32::from(
                                    u16::from_le_bytes([self.buf[8], self.buf[9]]) & 0x3fff,
                                );
                                if w == 0 || h == 0 || w > MAX_DIMENSION || h > MAX_DIMENSION {
                                    return Err(Status::Invalid);
                                }
                                meta.width = w;
                                meta.height = h;
                                meta.bit_depth = 8;
                                meta.alpha = Some(false);
                                self.saw_image = true;
                            }
                            _ => {}
                        }
                        self.buf.clear();
                        self.phase = if self.skip_remaining == 0 {
                            WebpPhase::ChunkHeader
                        } else {
                            WebpPhase::ChunkSkip
                        };
                    }
                }
                WebpPhase::ChunkSkip => {
                    let take = (self.skip_remaining as usize).min(input.len());
                    self.skip_remaining -= take as u64;
                    input = &input[take..];
                    if self.skip_remaining == 0 {
                        self.phase = WebpPhase::ChunkHeader;
                    }
                }
            }
        }
        Ok(())
    }

    fn finish(&mut self, meta: &mut RasterStreamMeta, total_bytes: u64) -> Status {
        if !self.saw_image || self.phase != WebpPhase::ChunkHeader || !self.buf.is_empty() {
            return Status::Incomplete;
        }
        if total_bytes != self.declared_total {
            return Status::Invalid;
        }
        meta.frames = self.anmf_frames.max(1);
        meta.compute_estimate();
        Status::Valid
    }
}

// --- GIF ---

#[derive(Default)]
struct GifState {
    phase: GifPhase,
    buf: Vec<u8>,
    skip_remaining: usize,
    frames: u32,
    saw_trailer: bool,
}

#[derive(Default, PartialEq, Eq)]
enum GifPhase {
    #[default]
    Header,
    SkipGct,
    BlockTag,
    ExtLabel,
    SubBlockLen,
    SubBlockData,
    ImageDesc,
    SkipLct,
    LzwMinCode,
    Done,
}

impl GifState {
    fn push(&mut self, mut input: &[u8], meta: &mut RasterStreamMeta) -> Result<(), Status> {
        while !input.is_empty() {
            match self.phase {
                GifPhase::Header => {
                    let need = 13 - self.buf.len();
                    let take = need.min(input.len());
                    self.buf.extend_from_slice(&input[..take]);
                    input = &input[take..];
                    if self.buf.len() == 13 {
                        if &self.buf[0..6] != b"GIF87a" && &self.buf[0..6] != b"GIF89a" {
                            return Err(Status::Invalid);
                        }
                        let w = u32::from(u16::from_le_bytes([self.buf[6], self.buf[7]]));
                        let h = u32::from(u16::from_le_bytes([self.buf[8], self.buf[9]]));
                        if w == 0 || h == 0 || w > MAX_DIMENSION || h > MAX_DIMENSION {
                            return Err(Status::Invalid);
                        }
                        meta.width = w;
                        meta.height = h;
                        meta.bit_depth = 8;
                        meta.alpha = Some(true);
                        let packed = self.buf[10];
                        let has_gct = (packed & 0x80) != 0;
                        let gct_size = if has_gct {
                            3usize * (1usize << ((packed & 0x07) + 1))
                        } else {
                            0
                        };
                        self.buf.clear();
                        if gct_size > 0 {
                            self.skip_remaining = gct_size;
                            self.phase = GifPhase::SkipGct;
                        } else {
                            self.phase = GifPhase::BlockTag;
                        }
                    }
                }
                GifPhase::SkipGct => {
                    let take = self.skip_remaining.min(input.len());
                    self.skip_remaining -= take;
                    input = &input[take..];
                    if self.skip_remaining == 0 {
                        self.phase = GifPhase::BlockTag;
                    }
                }
                GifPhase::BlockTag => {
                    let tag = input[0];
                    input = &input[1..];
                    match tag {
                        0x3b => {
                            self.saw_trailer = true;
                            self.phase = GifPhase::Done;
                        }
                        0x21 => {
                            self.phase = GifPhase::ExtLabel;
                        }
                        0x2c => {
                            self.frames = self.frames.checked_add(1).ok_or(Status::Limit)?;
                            if self.frames > MAX_FRAMES {
                                return Err(Status::Limit);
                            }
                            self.buf.clear();
                            self.phase = GifPhase::ImageDesc;
                        }
                        0x00 => {
                            // Some encoders emit stray 0x00 padding between blocks
                        }
                        _ => return Err(Status::Invalid),
                    }
                }
                GifPhase::ExtLabel => {
                    input = &input[1..];
                    self.phase = GifPhase::SubBlockLen;
                }
                GifPhase::ImageDesc => {
                    let need = 9 - self.buf.len();
                    let take = need.min(input.len());
                    self.buf.extend_from_slice(&input[..take]);
                    input = &input[take..];
                    if self.buf.len() == 9 {
                        let packed = self.buf[8];
                        let has_lct = (packed & 0x80) != 0;
                        let lct_size = if has_lct {
                            3usize * (1usize << ((packed & 0x07) + 1))
                        } else {
                            0
                        };
                        self.buf.clear();
                        if lct_size > 0 {
                            self.skip_remaining = lct_size;
                            self.phase = GifPhase::SkipLct;
                        } else {
                            self.phase = GifPhase::LzwMinCode;
                        }
                    }
                }
                GifPhase::SkipLct => {
                    let take = self.skip_remaining.min(input.len());
                    self.skip_remaining -= take;
                    input = &input[take..];
                    if self.skip_remaining == 0 {
                        self.phase = GifPhase::LzwMinCode;
                    }
                }
                GifPhase::LzwMinCode => {
                    let min_code = input[0];
                    input = &input[1..];
                    if min_code > 12 {
                        return Err(Status::Invalid);
                    }
                    self.phase = GifPhase::SubBlockLen;
                }
                GifPhase::SubBlockLen => {
                    let len = input[0] as usize;
                    input = &input[1..];
                    if len == 0 {
                        self.phase = GifPhase::BlockTag;
                    } else {
                        self.skip_remaining = len;
                        self.phase = GifPhase::SubBlockData;
                    }
                }
                GifPhase::SubBlockData => {
                    let take = self.skip_remaining.min(input.len());
                    self.skip_remaining -= take;
                    input = &input[take..];
                    if self.skip_remaining == 0 {
                        self.phase = GifPhase::SubBlockLen;
                    }
                }
                GifPhase::Done => {
                    return Ok(());
                }
            }
        }
        Ok(())
    }

    fn finish(&mut self, meta: &mut RasterStreamMeta) -> Status {
        if self.saw_trailer && self.frames > 0 {
            meta.frames = self.frames;
            meta.compute_estimate();
            Status::Valid
        } else {
            Status::Incomplete
        }
    }
}

// --- AVIF (ISO BMFF container) ---

#[derive(Default)]
struct AvifState {
    phase: AvifPhase,
    buf: Vec<u8>,
    box_type: [u8; 4],
    remaining: u64,
    open_ended: bool,
    boxes: u32,
    saw_ftyp: bool,
    saw_meta: bool,
    saw_mdat: bool,
    meta_bytes: Vec<u8>,
}

#[derive(Default, PartialEq, Eq)]
enum AvifPhase {
    #[default]
    BoxHeader,
    ExtendedSize,
    CaptureFtyp,
    CaptureMeta,
    SkipPayload,
}

impl AvifState {
    fn push(&mut self, mut input: &[u8], meta: &mut RasterStreamMeta) -> Result<(), Status> {
        while !input.is_empty() {
            match self.phase {
                AvifPhase::BoxHeader => {
                    let need = 8 - self.buf.len();
                    let take = need.min(input.len());
                    self.buf.extend_from_slice(&input[..take]);
                    input = &input[take..];
                    if self.buf.len() == 8 {
                        self.boxes = self.boxes.checked_add(1).ok_or(Status::Limit)?;
                        if self.boxes > 4096 {
                            return Err(Status::Limit);
                        }
                        let size32 = u32::from_be_bytes(self.buf[0..4].try_into().unwrap());
                        let btype: [u8; 4] = self.buf[4..8].try_into().unwrap();
                        self.box_type = btype;
                        self.buf.clear();
                        if !self.saw_ftyp && &btype != b"ftyp" {
                            return Err(Status::Invalid);
                        }
                        if size32 == 1 {
                            self.phase = AvifPhase::ExtendedSize;
                        } else if size32 == 0 {
                            self.open_ended = true;
                            self.remaining = u64::MAX;
                            self.begin_payload()?;
                        } else if size32 < 8 {
                            return Err(Status::Invalid);
                        } else {
                            self.open_ended = false;
                            self.remaining = u64::from(size32 - 8);
                            self.begin_payload()?;
                        }
                    }
                }
                AvifPhase::ExtendedSize => {
                    let need = 8 - self.buf.len();
                    let take = need.min(input.len());
                    self.buf.extend_from_slice(&input[..take]);
                    input = &input[take..];
                    if self.buf.len() == 8 {
                        let size64 = u64::from_be_bytes(self.buf[0..8].try_into().unwrap());
                        self.buf.clear();
                        if !(16..=MAX_RASTER_BYTES).contains(&size64) {
                            return Err(Status::Invalid);
                        }
                        self.open_ended = false;
                        self.remaining = size64 - 16;
                        self.begin_payload()?;
                    }
                }
                AvifPhase::CaptureFtyp => {
                    let take = (self.remaining as usize).min(input.len());
                    self.buf.extend_from_slice(&input[..take]);
                    self.remaining -= take as u64;
                    input = &input[take..];
                    if self.remaining == 0 {
                        if self.buf.len() < 8 {
                            return Err(Status::Invalid);
                        }
                        let major = &self.buf[0..4];
                        let mut avif_brand = matches!(major, b"avif" | b"avis");
                        if !avif_brand && matches!(major, b"mif1" | b"msf1") {
                            for brand in self.buf[8..].as_chunks::<4>().0 {
                                if matches!(brand.as_slice(), b"avif" | b"avis") {
                                    avif_brand = true;
                                    break;
                                }
                            }
                        }
                        if !avif_brand {
                            return Err(Status::Invalid);
                        }
                        if major == b"avis" {
                            meta.frames = 2; // indicates animated sequence
                        } else if meta.frames == 0 {
                            meta.frames = 1;
                        }
                        self.saw_ftyp = true;
                        self.buf.clear();
                        self.phase = AvifPhase::BoxHeader;
                    }
                }
                AvifPhase::CaptureMeta => {
                    let take = (self.remaining as usize).min(input.len());
                    self.meta_bytes.extend_from_slice(&input[..take]);
                    self.remaining -= take as u64;
                    input = &input[take..];
                    if self.remaining == 0 {
                        parse_avif_ispe(&self.meta_bytes, meta)?;
                        self.saw_meta = true;
                        self.meta_bytes.clear();
                        self.phase = AvifPhase::BoxHeader;
                    }
                }
                AvifPhase::SkipPayload => {
                    if self.open_ended {
                        input = &[];
                    } else {
                        let take = (self.remaining as usize).min(input.len());
                        self.remaining -= take as u64;
                        input = &input[take..];
                        if self.remaining == 0 {
                            self.phase = AvifPhase::BoxHeader;
                        }
                    }
                }
            }
        }
        Ok(())
    }

    fn begin_payload(&mut self) -> Result<(), Status> {
        if &self.box_type == b"ftyp" {
            if self.open_ended || self.remaining > 1024 {
                return Err(Status::Invalid);
            }
            self.phase = AvifPhase::CaptureFtyp;
            return Ok(());
        }
        if &self.box_type == b"meta" && !self.saw_meta {
            if self.open_ended || self.remaining > MAX_AVIF_META as u64 {
                return Err(Status::Limit);
            }
            self.meta_bytes.clear();
            self.phase = AvifPhase::CaptureMeta;
            return Ok(());
        }
        if &self.box_type == b"mdat" && (self.open_ended || self.remaining > 0) {
            self.saw_mdat = true;
        }
        self.phase = if !self.open_ended && self.remaining == 0 {
            AvifPhase::BoxHeader
        } else {
            AvifPhase::SkipPayload
        };
        Ok(())
    }

    fn finish(&mut self, meta: &mut RasterStreamMeta) -> Status {
        let clean_eof = self.phase == AvifPhase::BoxHeader && self.buf.is_empty()
            || (self.phase == AvifPhase::SkipPayload && self.open_ended);
        if clean_eof && self.saw_ftyp && self.saw_meta && self.saw_mdat && meta.width > 0 {
            meta.bit_depth = meta.bit_depth.max(8);
            meta.frames = meta.frames.max(1);
            meta.compute_estimate();
            Status::Valid
        } else {
            Status::Incomplete
        }
    }
}

fn parse_avif_ispe(meta_payload: &[u8], meta: &mut RasterStreamMeta) -> Result<(), Status> {
    // FullBox `meta` starts with 4-byte version/flags.
    if meta_payload.len() < 4 {
        return Err(Status::Invalid);
    }
    let mut stack: Vec<(&[u8], u8)> = vec![(&meta_payload[4..], 0)];
    let mut visited = 0u32;
    while let Some((mut slice, depth)) = stack.pop() {
        if depth > 6 {
            continue;
        }
        while slice.len() >= 8 {
            visited += 1;
            if visited > 1024 {
                return Err(Status::Limit);
            }
            let size = u32::from_be_bytes(slice[0..4].try_into().unwrap()) as usize;
            let btype = &slice[4..8];
            if size < 8 || size > slice.len() {
                break;
            }
            let body = &slice[8..size];
            if btype == b"ispe" && body.len() >= 12 {
                let w = u32::from_be_bytes(body[4..8].try_into().unwrap());
                let h = u32::from_be_bytes(body[8..12].try_into().unwrap());
                if w > 0 && h > 0 && w <= MAX_DIMENSION && h <= MAX_DIMENSION {
                    meta.width = meta.width.max(w);
                    meta.height = meta.height.max(h);
                }
            } else if matches!(btype, b"iprp" | b"ipco") {
                stack.push((body, depth + 1));
            }
            slice = &slice[size..];
        }
    }
    if meta.width == 0 || meta.height == 0 {
        return Err(Status::Invalid);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn minimal_png(width: u32, height: u32) -> Vec<u8> {
        let mut out = Vec::new();
        out.extend_from_slice(b"\x89PNG\r\n\x1a\n");
        // IHDR
        out.extend_from_slice(&13u32.to_be_bytes());
        out.extend_from_slice(b"IHDR");
        out.extend_from_slice(&width.to_be_bytes());
        out.extend_from_slice(&height.to_be_bytes());
        out.extend_from_slice(&[8, 6, 0, 0, 0]);
        out.extend_from_slice(&[0, 0, 0, 0]); // CRC placeholder
        // IDAT
        out.extend_from_slice(&4u32.to_be_bytes());
        out.extend_from_slice(b"IDAT");
        out.extend_from_slice(&[1, 2, 3, 4]);
        out.extend_from_slice(&[0, 0, 0, 0]);
        // IEND
        out.extend_from_slice(&0u32.to_be_bytes());
        out.extend_from_slice(b"IEND");
        out.extend_from_slice(&[0, 0, 0, 0]);
        out
    }

    fn minimal_jpeg(width: u16, height: u16) -> Vec<u8> {
        let mut out = vec![0xff, 0xd8];
        // SOF0
        out.extend_from_slice(&[0xff, 0xc0, 0x00, 0x0b, 0x08]);
        out.extend_from_slice(&height.to_be_bytes());
        out.extend_from_slice(&width.to_be_bytes());
        out.extend_from_slice(&[0x01, 0x01, 0x11, 0x00]);
        // SOS
        out.extend_from_slice(&[0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00]);
        // Entropy data with stuffed FF 00
        out.extend_from_slice(&[0x12, 0xff, 0x00, 0x34]);
        // EOI
        out.extend_from_slice(&[0xff, 0xd9]);
        out
    }

    #[test]
    fn validates_png_across_arbitrary_chunk_boundaries() {
        let bytes = minimal_png(1920, 1080);
        for step in [1usize, 3, 7, 13, 64, bytes.len()] {
            let mut v = RasterStreamValidator::new(RasterFormat::Png);
            for chunk in bytes.chunks(step) {
                v.push(chunk).unwrap();
            }
            assert_eq!(v.finish(), Status::Valid);
            assert_eq!(v.meta().width, 1920);
            assert_eq!(v.meta().height, 1080);
            assert_eq!(v.meta().alpha, Some(true));
        }
    }

    #[test]
    fn validates_jpeg_across_arbitrary_chunk_boundaries() {
        let bytes = minimal_jpeg(800, 600);
        for step in [1usize, 2, 5, 11, bytes.len()] {
            let mut v = RasterStreamValidator::new(RasterFormat::Jpeg);
            for chunk in bytes.chunks(step) {
                v.push(chunk).unwrap();
            }
            assert_eq!(v.finish(), Status::Valid);
            assert_eq!(v.meta().width, 800);
            assert_eq!(v.meta().height, 600);
        }
    }

    #[test]
    fn rejects_png_decompression_bomb_dimensions_and_truncation() {
        let bomb = minimal_png(65_535, 65_535);
        let mut v = RasterStreamValidator::new(RasterFormat::Png);
        assert_eq!(v.push(&bomb), Err(Status::Invalid));

        let valid = minimal_png(64, 64);
        let mut trunc = RasterStreamValidator::new(RasterFormat::Png);
        trunc.push(&valid[..valid.len() - 5]).unwrap();
        assert_eq!(trunc.finish(), Status::Incomplete);
    }
}
