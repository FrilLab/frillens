#![forbid(unsafe_code)]

use wasm_bindgen::prelude::*;

#[wasm_bindgen]
pub fn abi_version() -> u32 {
    2
}

use frillens_binary::IsoValidator;

#[wasm_bindgen]
pub struct IsoValidation(Option<IsoValidator>);

#[wasm_bindgen]
impl IsoValidation {
    #[wasm_bindgen(constructor)]
    pub fn new(quicktime: bool) -> Self {
        Self(Some(IsoValidator::new(quicktime)))
    }

    pub fn push(&mut self, chunk: &[u8]) -> u8 {
        match self.0.as_mut() {
            Some(validator) => validator
                .push(chunk)
                .map_or_else(|status| status as u8, |()| 0),
            None => 1,
        }
    }

    pub fn finish(&mut self) -> u8 {
        self.0
            .take()
            .map_or(1, |validator| validator.finish() as u8)
    }
}

use frillens_archive::{Archive, ArchiveError};

fn archive_error(error: ArchiveError) -> JsValue {
    JsValue::from_str(match error {
        ArchiveError::Limit => "archive limit",
        ArchiveError::Filename => "archive filename",
        ArchiveError::State => "archive state",
        ArchiveError::Length => "archive length",
    })
}

#[wasm_bindgen]
pub struct ZipArchive(Option<Archive>);

impl Default for ZipArchive {
    fn default() -> Self {
        Self::new(false)
    }
}

#[wasm_bindgen]
impl ZipArchive {
    #[wasm_bindgen(constructor)]
    pub fn new(file_backed: bool) -> Self {
        Self(Some(Archive::new(file_backed)))
    }

    pub fn begin(&mut self, name: &str, size: u32, deflate: bool) -> Result<Vec<u8>, JsValue> {
        self.0
            .as_mut()
            .ok_or_else(|| archive_error(ArchiveError::State))?
            .begin(name, size, deflate)
            .map_err(archive_error)
    }

    pub fn begin_unknown(&mut self, name: &str) -> Result<Vec<u8>, JsValue> {
        self.0
            .as_mut()
            .ok_or_else(|| archive_error(ArchiveError::State))?
            .begin_unknown(name)
            .map_err(archive_error)
    }

    pub fn append(&mut self, bytes: &[u8]) -> Result<Vec<u8>, JsValue> {
        self.0
            .as_mut()
            .ok_or_else(|| archive_error(ArchiveError::State))?
            .append(bytes)
            .map_err(archive_error)
    }

    pub fn end(&mut self) -> Result<Vec<u8>, JsValue> {
        self.0
            .as_mut()
            .ok_or_else(|| archive_error(ArchiveError::State))?
            .end()
            .map_err(archive_error)
    }

    pub fn finish(&mut self) -> Result<Vec<u8>, JsValue> {
        self.0
            .take()
            .ok_or_else(|| archive_error(ArchiveError::State))?
            .finish()
            .map_err(archive_error)
    }
}

#[wasm_bindgen]
pub struct GlbHeaders(frillens_binary::GlbLayout);

#[wasm_bindgen]
impl GlbHeaders {
    #[wasm_bindgen(constructor)]
    pub fn new(prefix: &[u8], total: u32) -> Result<Self, JsValue> {
        frillens_binary::GlbLayout::new(prefix, total)
            .map(Self)
            .map_err(|_| JsValue::from_str("invalid GLB header"))
    }

    pub fn chunk(&mut self, header: &[u8]) -> Result<u32, JsValue> {
        self.0
            .chunk(header)
            .map_err(|_| JsValue::from_str("invalid GLB chunk"))
    }

    pub fn finished(&self) -> bool {
        self.0.finished()
    }
}

#[wasm_bindgen]
pub fn raster_header(bytes: &[u8]) -> Vec<u32> {
    frillens_binary::raster_header(bytes).map_or_else(Vec::new, |header| {
        vec![
            header.bit_depth.into(),
            header.alpha.map_or(2, u32::from),
            header.frames,
            u32::from(header.srgb),
        ]
    })
}

#[wasm_bindgen]
pub struct InspectedFont(frillens_binary::FontDetails);

#[wasm_bindgen]
impl InspectedFont {
    pub fn format(&self) -> String {
        self.0.format.to_owned()
    }
    pub fn full_name(&self) -> String {
        self.0.full_name.clone()
    }
    pub fn postscript(&self) -> String {
        self.0.postscript.clone()
    }
    pub fn ascent(&self) -> i16 {
        self.0.ascent
    }
    pub fn descent(&self) -> i16 {
        self.0.descent
    }
    pub fn width(&self) -> u16 {
        self.0.width
    }
    pub fn family(&self) -> String {
        self.0.family.clone()
    }
    pub fn style(&self) -> String {
        self.0.style.clone()
    }
    pub fn license(&self) -> String {
        self.0.license.clone()
    }
    pub fn glyphs(&self) -> u16 {
        self.0.glyphs
    }
    pub fn weight(&self) -> u16 {
        self.0.weight
    }
    pub fn units_per_em(&self) -> u16 {
        self.0.units_per_em
    }
    pub fn sample_coverage(&self) -> String {
        self.0.sample_coverage.clone()
    }
    pub fn axes_count(&self) -> usize {
        self.0.axes.len()
    }
    pub fn axis_tag(&self, index: usize) -> String {
        self.0
            .axes
            .get(index)
            .map_or_else(String::new, |axis| axis.tag.clone())
    }
    pub fn axis_values(&self, index: usize) -> Vec<f32> {
        self.0.axes.get(index).map_or_else(Vec::new, |axis| {
            vec![axis.minimum, axis.default, axis.maximum]
        })
    }
}

#[wasm_bindgen]
pub fn inspect_font(bytes: &[u8]) -> Option<InspectedFont> {
    frillens_binary::inspect_font(bytes).ok().map(InspectedFont)
}

#[wasm_bindgen]
pub struct WaveValidation(Option<frillens_binary::WaveValidator>);

impl Default for WaveValidation {
    fn default() -> Self {
        Self::new()
    }
}

#[wasm_bindgen]
impl WaveValidation {
    #[wasm_bindgen(constructor)]
    pub fn new() -> Self {
        Self(Some(frillens_binary::WaveValidator::default()))
    }
    pub fn push(&mut self, chunk: &[u8]) -> u8 {
        self.0.as_mut().map_or(1, |validator| {
            validator
                .push(chunk)
                .map_or_else(|status| status as u8, |()| 0)
        })
    }
    pub fn finish(&mut self) -> u8 {
        self.0
            .take()
            .map_or(1, |validator| validator.finish() as u8)
    }
}

#[wasm_bindgen]
pub struct Mp3Validation(Option<frillens_binary::Mp3Validator>);

impl Default for Mp3Validation {
    fn default() -> Self {
        Self::new()
    }
}

#[wasm_bindgen]
impl Mp3Validation {
    #[wasm_bindgen(constructor)]
    pub fn new() -> Self {
        Self(Some(frillens_binary::Mp3Validator::default()))
    }
    pub fn push(&mut self, chunk: &[u8]) -> u8 {
        self.0.as_mut().map_or(1, |validator| {
            validator
                .push(chunk)
                .map_or_else(|status| status as u8, |()| 0)
        })
    }
    pub fn finish(&mut self) -> u8 {
        self.0
            .take()
            .map_or(1, |validator| validator.finish() as u8)
    }
}

#[wasm_bindgen]
pub struct RasterStreamValidation(Option<frillens_binary::RasterStreamValidator>);

#[wasm_bindgen]
impl RasterStreamValidation {
    #[wasm_bindgen(constructor)]
    pub fn new(format_code: u8) -> Result<Self, JsValue> {
        let format = frillens_binary::RasterFormat::from_code(format_code)
            .ok_or_else(|| JsValue::from_str("unsupported raster format"))?;
        Ok(Self(Some(frillens_binary::RasterStreamValidator::new(
            format,
        ))))
    }

    pub fn push(&mut self, chunk: &[u8]) -> u8 {
        self.0.as_mut().map_or(1, |validator| {
            validator
                .push(chunk)
                .map_or_else(|status| status as u8, |()| 0)
        })
    }

    pub fn finish(&mut self) -> u8 {
        self.0
            .as_mut()
            .map_or(1, |validator| validator.finish() as u8)
    }

    /// Returns `[width, height, frames, bit_depth, alpha(0/1/2), decoded_bytes_lo, decoded_bytes_hi]`.
    pub fn meta(&self) -> Vec<u32> {
        let Some(validator) = self.0.as_ref() else {
            return Vec::new();
        };
        let m = validator.meta();
        vec![
            m.width,
            m.height,
            m.frames,
            u32::from(m.bit_depth),
            m.alpha.map_or(2, u32::from),
            (m.decoded_bytes_estimate & 0xffff_ffff) as u32,
            (m.decoded_bytes_estimate >> 32) as u32,
        ]
    }
}

#[wasm_bindgen]
pub struct HdrStreamDecoder(Option<frillens_binary::HdrPreviewDecoder>);

#[wasm_bindgen]
impl HdrStreamDecoder {
    #[wasm_bindgen(constructor)]
    pub fn new(target_width: u32, target_height: u32) -> Result<Self, JsValue> {
        frillens_binary::HdrPreviewDecoder::new(target_width, target_height)
            .map(|decoder| Self(Some(decoder)))
            .map_err(|_| JsValue::from_str("invalid HDR preview dimensions"))
    }

    pub fn push(&mut self, chunk: &[u8]) -> u8 {
        self.0.as_mut().map_or(1, |decoder| {
            decoder
                .push(chunk)
                .map_or_else(|status| status as u8, |()| 0)
        })
    }

    pub fn finish(&mut self) -> u8 {
        self.0.as_mut().map_or(1, |decoder| decoder.finish() as u8)
    }

    /// Returns `[source_width, source_height, output_width, output_height]`.
    pub fn dimensions(&self) -> Vec<u32> {
        let Some(decoder) = self.0.as_ref() else {
            return Vec::new();
        };
        let Some(hdr) = decoder.header() else {
            return Vec::new();
        };
        vec![
            hdr.width,
            hdr.height,
            decoder.output_width(),
            decoder.output_height(),
        ]
    }

    pub fn format(&self) -> String {
        self.0
            .as_ref()
            .and_then(|decoder| decoder.header())
            .map_or_else(String::new, |hdr| hdr.format.clone())
    }

    pub fn orientation(&self) -> String {
        self.0
            .as_ref()
            .and_then(|decoder| decoder.header())
            .map_or_else(String::new, |hdr| {
                let y = if hdr.orientation.flip_y { "+Y" } else { "-Y" };
                let x = if hdr.orientation.flip_x { "-X" } else { "+X" };
                format!("{y} {x}")
            })
    }

    pub fn take_pixels(&mut self) -> Vec<f32> {
        self.0
            .take()
            .map_or_else(Vec::new, |mut decoder| decoder.take_rgba_f32())
    }
}

/// Validates a KTX2 header and level index table from a bounded prefix.
/// Returns `[vk_format, width, height, depth, layers, faces, levels, supercompression, compressed_lo, compressed_hi, decoded_lo, decoded_hi]`
/// or an empty Vec if invalid/incomplete.
#[wasm_bindgen]
pub fn inspect_ktx2_prefix(bytes: &[u8], total_file_len: f64) -> Vec<u32> {
    if !total_file_len.is_finite() || total_file_len < 0.0 {
        return Vec::new();
    }
    let total = total_file_len as u64;
    match frillens_binary::inspect_ktx2_header(bytes, total) {
        Ok(info) => vec![
            info.vk_format,
            info.width,
            info.height,
            info.depth,
            info.layers,
            info.faces,
            info.levels,
            info.supercompression,
            (info.compressed_bytes & 0xffff_ffff) as u32,
            (info.compressed_bytes >> 32) as u32,
            (info.decoded_rgba_estimate & 0xffff_ffff) as u32,
            (info.decoded_rgba_estimate >> 32) as u32,
        ],
        Err(_) => Vec::new(),
    }
}
