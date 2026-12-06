use crate::Status;

const MAX_HEADER_BYTES: usize = 4096;
const MAX_HEADER_LINES: usize = 64;
const MAX_HDR_DIMENSION: u32 = 65_536;
const MAX_HDR_PIXELS: u64 = 40_000_000;
const MAX_PREVIEW_PIXELS: usize = 2_000_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct HdrOrientation {
    pub flip_y: bool,
    pub flip_x: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HdrHeader {
    pub width: u32,
    pub height: u32,
    pub format: String,
    pub orientation: HdrOrientation,
    pub payload_offset: usize,
}

/// Parses a standard Radiance RGBE header from a byte prefix.
/// Returns `Ok(Some(header))` when complete, `Ok(None)` if more bytes are needed,
/// or `Err(Status::Invalid)` for malformed headers or unsupported dimensions.
pub fn parse_hdr_header(bytes: &[u8]) -> Result<Option<HdrHeader>, Status> {
    if bytes.len() < 10 {
        return Ok(None);
    }
    if !(bytes.starts_with(b"#?RADIANCE") || bytes.starts_with(b"#?RGBE")) {
        return Err(Status::Invalid);
    }
    let limit = bytes.len().min(MAX_HEADER_BYTES);
    let mut pos = 0usize;
    let mut lines = 0usize;
    let mut format = String::from("32-bit_rle_rgbe");
    while pos < limit {
        let Some(rel_nl) = bytes[pos..limit].iter().position(|&b| b == b'\n') else {
            if bytes.len() >= MAX_HEADER_BYTES {
                return Err(Status::Invalid);
            }
            return Ok(None);
        };
        let line_end = pos + rel_nl;
        let line_bytes = if line_end > pos && bytes[line_end - 1] == b'\r' {
            &bytes[pos..line_end - 1]
        } else {
            &bytes[pos..line_end]
        };
        pos = line_end + 1;
        lines += 1;
        if lines > MAX_HEADER_LINES {
            return Err(Status::Invalid);
        }
        if lines == 1 {
            continue;
        }
        let line = String::from_utf8_lossy(line_bytes);
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        if let Some(rest) = trimmed.strip_prefix("FORMAT") {
            let rest = rest.trim_start();
            if let Some(val) = rest.strip_prefix('=') {
                let cleaned = val.trim();
                if !cleaned.is_empty() {
                    format = cleaned.chars().take(64).collect();
                }
                continue;
            }
        }
        if let Some((width, height, orientation)) = parse_resolution_line(trimmed) {
            let pixels = u64::from(width) * u64::from(height);
            if width == 0
                || height == 0
                || width > MAX_HDR_DIMENSION
                || height > MAX_HDR_DIMENSION
                || pixels > MAX_HDR_PIXELS
            {
                return Err(Status::Invalid);
            }
            if format != "32-bit_rle_rgbe" {
                return Err(Status::Invalid);
            }
            return Ok(Some(HdrHeader {
                width,
                height,
                format,
                orientation,
                payload_offset: pos,
            }));
        }
    }
    if bytes.len() >= MAX_HEADER_BYTES {
        return Err(Status::Invalid);
    }
    Ok(None)
}

fn parse_resolution_line(line: &str) -> Option<(u32, u32, HdrOrientation)> {
    let mut parts = line.split_whitespace();
    let a1 = parts.next()?;
    let v1: u32 = parts.next()?.parse().ok()?;
    let a2 = parts.next()?;
    let v2: u32 = parts.next()?.parse().ok()?;
    if parts.next().is_some() {
        return None;
    }
    match (a1, a2) {
        ("-Y", "+X") => Some((
            v2,
            v1,
            HdrOrientation {
                flip_y: false,
                flip_x: false,
            },
        )),
        ("+Y", "+X") => Some((
            v2,
            v1,
            HdrOrientation {
                flip_y: true,
                flip_x: false,
            },
        )),
        ("-Y", "-X") => Some((
            v2,
            v1,
            HdrOrientation {
                flip_y: false,
                flip_x: true,
            },
        )),
        ("+Y", "-X") => Some((
            v2,
            v1,
            HdrOrientation {
                flip_y: true,
                flip_x: true,
            },
        )),
        _ => None,
    }
}

/// Incremental scanline-streaming Radiance HDR validator and bounded
/// box-filtered preview decoder. Never allocates a full-resolution Float32 buffer.
pub struct HdrPreviewDecoder {
    target_width: usize,
    target_height: usize,
    header_buf: Vec<u8>,
    header: Option<HdrHeader>,
    scanline_phase: ScanlinePhase,
    row_index: usize,
    channel: usize,
    written: usize,
    rle_count: usize,
    rle_is_run: bool,
    /// Single scanline scratch buffer: 4 channels * width bytes (planar during RLE, interleaved for raw)
    scanline: Vec<u8>,
    /// Bounded output accumulator: target_width * target_height * 4 floats (R, G, B, weight)
    accum: Vec<f32>,
    failed: Option<Status>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ScanlinePhase {
    Header,
    RowLead,
    RleCode,
    RleRunValue,
    RleLiteral,
    RawPixels,
    Done,
}

impl HdrPreviewDecoder {
    pub fn new(target_width: u32, target_height: u32) -> Result<Self, Status> {
        let tw = target_width as usize;
        let th = target_height as usize;
        if tw == 0 || th == 0 || tw.saturating_mul(th) > MAX_PREVIEW_PIXELS {
            return Err(Status::Limit);
        }
        Ok(Self {
            target_width: tw,
            target_height: th,
            header_buf: Vec::new(),
            header: None,
            scanline_phase: ScanlinePhase::Header,
            row_index: 0,
            channel: 0,
            written: 0,
            rle_count: 0,
            rle_is_run: false,
            scanline: Vec::new(),
            accum: Vec::new(),
            failed: None,
        })
    }

    pub fn header(&self) -> Option<&HdrHeader> {
        self.header.as_ref()
    }

    pub fn push(&mut self, mut input: &[u8]) -> Result<(), Status> {
        if let Some(status) = self.failed {
            return Err(status);
        }
        let res = self.push_inner(&mut input);
        if let Err(status) = res {
            self.failed = Some(status);
        }
        res
    }

    fn push_inner(&mut self, input: &mut &[u8]) -> Result<(), Status> {
        while !input.is_empty() {
            match self.scanline_phase {
                ScanlinePhase::Header => {
                    let take = (MAX_HEADER_BYTES - self.header_buf.len()).min(input.len());
                    self.header_buf.extend_from_slice(&input[..take]);
                    *input = &input[take..];
                    if let Some(hdr) = parse_hdr_header(&self.header_buf)? {
                        let leftover = self.header_buf[hdr.payload_offset..].to_vec();
                        let width = hdr.width as usize;
                        // Clamp target dimensions to at most source dimensions
                        self.target_width = self.target_width.min(width);
                        self.target_height = self.target_height.min(hdr.height as usize);
                        self.scanline = vec![0u8; width * 4];
                        self.accum = vec![0.0f32; self.target_width * self.target_height * 4];
                        self.header = Some(hdr);
                        self.header_buf.clear();
                        self.scanline_phase = ScanlinePhase::RowLead;
                        if !leftover.is_empty() {
                            let mut slice = leftover.as_slice();
                            self.push_inner(&mut slice)?;
                        }
                    } else if self.header_buf.len() >= MAX_HEADER_BYTES {
                        return Err(Status::Invalid);
                    }
                }
                ScanlinePhase::RowLead => {
                    let need = 4 - self.header_buf.len();
                    let take = need.min(input.len());
                    self.header_buf.extend_from_slice(&input[..take]);
                    *input = &input[take..];
                    if self.header_buf.len() == 4 {
                        let width = self.header.as_ref().unwrap().width as usize;
                        let b0 = self.header_buf[0];
                        let b1 = self.header_buf[1];
                        let b2 = self.header_buf[2];
                        let b3 = self.header_buf[3];
                        let is_rle =
                            b0 == 2 && b1 == 2 && (8..=32767).contains(&width) && (b2 & 0x80) == 0;
                        if is_rle {
                            let scan_w = ((b2 as usize) << 8) | (b3 as usize);
                            if scan_w != width {
                                return Err(Status::Invalid);
                            }
                            self.header_buf.clear();
                            self.channel = 0;
                            self.written = 0;
                            self.scanline_phase = ScanlinePhase::RleCode;
                        } else {
                            // Uncompressed RGBE scanline; first 4 bytes are pixel 0
                            self.scanline[0..4].copy_from_slice(&self.header_buf[0..4]);
                            self.header_buf.clear();
                            self.written = 4;
                            if width == 1 {
                                self.commit_scanline(false);
                            } else {
                                self.scanline_phase = ScanlinePhase::RawPixels;
                            }
                        }
                    }
                }
                ScanlinePhase::RleCode => {
                    let code = input[0];
                    *input = &input[1..];
                    if code == 0 {
                        return Err(Status::Invalid);
                    }
                    let width = self.header.as_ref().unwrap().width as usize;
                    if code > 128 {
                        let count = (code - 128) as usize;
                        if self.written + count > width {
                            return Err(Status::Invalid);
                        }
                        self.rle_count = count;
                        self.rle_is_run = true;
                        self.scanline_phase = ScanlinePhase::RleRunValue;
                    } else {
                        // Radiance adaptive RLE: 1..=128 are literal runs (inclusive of 128).
                        let count = code as usize;
                        if self.written + count > width {
                            return Err(Status::Invalid);
                        }
                        self.rle_count = count;
                        self.rle_is_run = false;
                        self.scanline_phase = ScanlinePhase::RleLiteral;
                    }
                }
                ScanlinePhase::RleRunValue => {
                    let val = input[0];
                    *input = &input[1..];
                    let width = self.header.as_ref().unwrap().width as usize;
                    let base = self.channel * width + self.written;
                    self.scanline[base..base + self.rle_count].fill(val);
                    self.written += self.rle_count;
                    self.advance_rle_channel(width);
                }
                ScanlinePhase::RleLiteral => {
                    let width = self.header.as_ref().unwrap().width as usize;
                    let take = self.rle_count.min(input.len());
                    let base = self.channel * width + self.written;
                    self.scanline[base..base + take].copy_from_slice(&input[..take]);
                    *input = &input[take..];
                    self.written += take;
                    self.rle_count -= take;
                    if self.rle_count == 0 {
                        self.advance_rle_channel(width);
                    }
                }
                ScanlinePhase::RawPixels => {
                    let total = self.scanline.len();
                    let need = total - self.written;
                    let take = need.min(input.len());
                    self.scanline[self.written..self.written + take]
                        .copy_from_slice(&input[..take]);
                    *input = &input[take..];
                    self.written += take;
                    if self.written == total {
                        self.commit_scanline(false);
                    }
                }
                ScanlinePhase::Done => {
                    // Ignore harmless trailing bytes or return Ok; all height scanlines validated.
                    return Ok(());
                }
            }
        }
        Ok(())
    }

    fn advance_rle_channel(&mut self, width: usize) {
        if self.written == width {
            self.channel += 1;
            self.written = 0;
            if self.channel == 4 {
                self.commit_scanline(true);
            } else {
                self.scanline_phase = ScanlinePhase::RleCode;
            }
        } else {
            self.scanline_phase = ScanlinePhase::RleCode;
        }
    }

    fn commit_scanline(&mut self, planar: bool) {
        let hdr = self.header.as_ref().unwrap();
        let src_w = hdr.width as usize;
        let src_h = hdr.height as usize;
        let dst_w = self.target_width;
        let dst_h = self.target_height;
        let src_y = if hdr.orientation.flip_y {
            src_h - 1 - self.row_index
        } else {
            self.row_index
        };
        let dst_y = (src_y * dst_h) / src_h;
        let row_base = dst_y * dst_w * 4;

        for x in 0..src_w {
            let (r, g, b, e) = if planar {
                (
                    self.scanline[x],
                    self.scanline[src_w + x],
                    self.scanline[src_w * 2 + x],
                    self.scanline[src_w * 3 + x],
                )
            } else {
                let p = x * 4;
                (
                    self.scanline[p],
                    self.scanline[p + 1],
                    self.scanline[p + 2],
                    self.scanline[p + 3],
                )
            };
            let (rf, gf, bf) = if e == 0 {
                (0.0f32, 0.0f32, 0.0f32)
            } else {
                // Standard Radiance RGBE decode matching Three.js HDRLoader
                let scale = 2.0f32.powi(i32::from(e) - 128) / 255.0;
                (
                    f32::from(r) * scale,
                    f32::from(g) * scale,
                    f32::from(b) * scale,
                )
            };
            let src_x = if hdr.orientation.flip_x {
                src_w - 1 - x
            } else {
                x
            };
            let dst_x = (src_x * dst_w) / src_w;
            let idx = row_base + dst_x * 4;
            self.accum[idx] += rf;
            self.accum[idx + 1] += gf;
            self.accum[idx + 2] += bf;
            self.accum[idx + 3] += 1.0;
        }

        self.row_index += 1;
        if self.row_index == src_h {
            self.scanline_phase = ScanlinePhase::Done;
        } else {
            self.scanline_phase = ScanlinePhase::RowLead;
        }
    }

    pub fn finish(&mut self) -> Status {
        if let Some(status) = self.failed {
            return status;
        }
        if self.scanline_phase == ScanlinePhase::Done {
            Status::Valid
        } else {
            Status::Incomplete
        }
    }

    pub fn output_width(&self) -> u32 {
        self.target_width as u32
    }

    pub fn output_height(&self) -> u32 {
        self.target_height as u32
    }

    /// Consumes the accumulator and returns normalized RGBA Float32 pixels (alpha = 1.0).
    pub fn take_rgba_f32(&mut self) -> Vec<f32> {
        let mut out = core::mem::take(&mut self.accum);
        for px in out.as_chunks_mut::<4>().0 {
            let w = px[3];
            if w > 0.0 {
                px[0] /= w;
                px[1] /= w;
                px[2] /= w;
            }
            px[3] = 1.0;
        }
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn build_synthetic_rle_hdr(width: u32, height: u32) -> Vec<u8> {
        let mut out = Vec::new();
        out.extend_from_slice(b"#?RADIANCE\n");
        out.extend_from_slice(b"# Synthetic Cannon_Exterior-like fixture\n");
        out.extend_from_slice(b"FORMAT=32-bit_rle_rgbe\n\n");
        out.extend_from_slice(format!("-Y {height} +X {width}\n").as_bytes());
        for y in 0..height {
            out.extend_from_slice(&[2, 2, (width >> 8) as u8, (width & 0xff) as u8]);
            let vals = [((y * 2) & 0xff) as u8, 128u8, 64u8, 129u8];
            for ch in vals {
                let mut rem = width as usize;
                while rem > 0 {
                    let run = rem.min(127);
                    out.push((128 + run) as u8);
                    out.push(ch);
                    rem -= run;
                }
            }
        }
        out
    }

    #[test]
    fn decodes_1024x512_rle_hdr_across_chunk_boundaries_into_bounded_preview() {
        let bytes = build_synthetic_rle_hdr(1024, 512);
        for step in [17usize, 513, bytes.len()] {
            let mut dec = HdrPreviewDecoder::new(192, 112).unwrap();
            for chunk in bytes.chunks(step) {
                dec.push(chunk).unwrap();
            }
            assert_eq!(dec.finish(), Status::Valid);
            let hdr = dec.header().unwrap();
            assert_eq!(hdr.width, 1024);
            assert_eq!(hdr.height, 512);
            assert_eq!(dec.output_width(), 192);
            assert_eq!(dec.output_height(), 112);
            let pixels = dec.take_rgba_f32();
            assert_eq!(pixels.len(), 192 * 112 * 4);
            assert!(pixels[1] > 0.5); // green channel non-zero
            assert_eq!(pixels[3], 1.0); // alpha = 1.0
        }
    }

    #[test]
    fn decodes_rle_hdr_with_128_byte_literal_packets() {
        // Adobe Photoshop and standard Radiance encoders emit code == 128 for
        // 128-byte non-run literal packets (e.g. Cannon_Exterior.hdr).
        let width = 256u32;
        let height = 4u32;
        let mut out = Vec::new();
        out.extend_from_slice(
            b"#?RADIANCE\n# Made with Adobe Photoshop\nGAMMA=1\nFORMAT=32-bit_rle_rgbe\n\n",
        );
        out.extend_from_slice(format!("-Y {height} +X {width}\n").as_bytes());
        for y in 0..height {
            out.extend_from_slice(&[2, 2, (width >> 8) as u8, (width & 0xff) as u8]);
            for ch in 0..4u8 {
                let val = if ch == 3 {
                    129u8
                } else {
                    ((y * 16 + u32::from(ch) * 32) & 0xff) as u8
                };
                // Emit two 128-byte literal runs (code = 128) per channel to cover width = 256.
                for _ in 0..2 {
                    out.push(128u8);
                    out.extend(std::iter::repeat_n(val, 128));
                }
            }
        }
        for step in [13usize, 127, 257, out.len()] {
            let mut dec = HdrPreviewDecoder::new(64, 4).unwrap();
            for chunk in out.chunks(step) {
                dec.push(chunk).unwrap();
            }
            assert_eq!(dec.finish(), Status::Valid);
            let hdr = dec.header().unwrap();
            assert_eq!(hdr.width, 256);
            assert_eq!(hdr.height, 4);
            let pixels = dec.take_rgba_f32();
            assert_eq!(pixels.len(), 64 * 4 * 4);
            assert_eq!(pixels[3], 1.0);
        }
    }

    #[test]
    fn rejects_truncated_and_overflowing_rle_hdr() {
        let bytes = build_synthetic_rle_hdr(32, 16);
        let mut trunc = HdrPreviewDecoder::new(32, 16).unwrap();
        trunc.push(&bytes[..bytes.len() - 10]).unwrap();
        assert_eq!(trunc.finish(), Status::Incomplete);

        // Corrupt RLE run to overflow scanline width
        let mut bad = Vec::new();
        bad.extend_from_slice(b"#?RADIANCE\nFORMAT=32-bit_rle_rgbe\n\n-Y 2 +X 16\n");
        bad.extend_from_slice(&[2, 2, 0, 16, 128 + 30, 100]);
        let mut dec = HdrPreviewDecoder::new(16, 2).unwrap();
        assert_eq!(dec.push(&bad), Err(Status::Invalid));
    }
}
