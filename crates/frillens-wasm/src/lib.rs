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
