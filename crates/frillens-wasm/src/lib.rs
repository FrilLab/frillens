#![forbid(unsafe_code)]

use wasm_bindgen::prelude::*;

#[wasm_bindgen]
pub fn abi_version() -> u32 {
    1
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
        Self::new()
    }
}

#[wasm_bindgen]
impl ZipArchive {
    #[wasm_bindgen(constructor)]
    pub fn new() -> Self {
        Self(Some(Archive::default()))
    }

    pub fn begin(&mut self, name: &str, size: u32, deflate: bool) -> Result<Vec<u8>, JsValue> {
        self.0
            .as_mut()
            .ok_or_else(|| archive_error(ArchiveError::State))?
            .begin(name, size, deflate)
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
