#![forbid(unsafe_code)]

use miniz_oxide::deflate::core::{
    CompressorOxide, TDEFLFlush, TDEFLStatus, compress_to_output, create_comp_flags_from_zip_params,
};
use std::collections::BTreeSet;

const MAX_ENTRIES: usize = 200;
const MAX_INPUT: u32 = 25 * 1024 * 1024;
pub const FILE_INPUT: u32 = 1024 * 1024 * 1024;
const FILE_OVERHEAD: u32 = 2 * 1024 * 1024;
const MAX_CHUNK: usize = 1024 * 1024;
pub const MAX_DEFLATE_BYTES: u32 = 32 * 1024 * 1024;
const FILE_FLAGS: u16 = (1 << 3) | (1 << 11); // data descriptor, UTF-8

#[derive(Debug, PartialEq, Eq)]
pub enum ArchiveError {
    Limit,
    Filename,
    State,
    Length,
}

struct Entry {
    name: String,
    offset: u32,
    declared: Option<u32>,
    size: u32,
    encoded: u32,
    method: u16,
    crc: crc32fast::Hasher,
    compressor: Option<Box<CompressorOxide>>,
}

pub struct Archive {
    names: BTreeSet<String>,
    current: Option<Entry>,
    directory: Vec<u8>,
    input: u32,
    output: u32,
    input_limit: u32,
    output_limit: u32,
    failed: bool,
}

impl Default for Archive {
    fn default() -> Self {
        Self::new(false)
    }
}

fn short(bytes: &mut Vec<u8>, value: u16) {
    bytes.extend_from_slice(&value.to_le_bytes());
}
fn long(bytes: &mut Vec<u8>, value: u32) {
    bytes.extend_from_slice(&value.to_le_bytes());
}

fn normalized_name(name: &str) -> Option<String> {
    if name.is_empty()
        || name.len() > 110
        || name.starts_with('.')
        || name.ends_with('.')
        || !name
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'.' | b'-' | b'_'))
    {
        return None;
    }
    let lower = name.to_ascii_lowercase();
    let stem = lower.split('.').next()?;
    let serial_device = stem.len() == 4
        && (stem.starts_with("com") || stem.starts_with("lpt"))
        && matches!(stem.as_bytes().last(), Some(b'1'..=b'9'));
    if matches!(stem, "con" | "prn" | "aux" | "nul") || serial_device {
        return None;
    }
    Some(lower)
}

impl Archive {
    pub fn new(file_backed: bool) -> Self {
        let input_limit = if file_backed { FILE_INPUT } else { MAX_INPUT };
        let overhead = if file_backed {
            FILE_OVERHEAD
        } else {
            128 * 1024
        };
        Self {
            names: BTreeSet::new(),
            current: None,
            directory: Vec::new(),
            input: 0,
            output: 0,
            input_limit,
            output_limit: input_limit + overhead,
            failed: false,
        }
    }

    fn reserve_output(&mut self, len: u32) -> Result<(), ArchiveError> {
        self.output = self
            .output
            .checked_add(len)
            .filter(|size| *size <= self.output_limit)
            .ok_or(ArchiveError::Limit)?;
        Ok(())
    }

    pub fn begin(&mut self, name: &str, size: u32, deflate: bool) -> Result<Vec<u8>, ArchiveError> {
        self.begin_entry(name, Some(size), deflate)
    }

    pub fn begin_unknown(&mut self, name: &str) -> Result<Vec<u8>, ArchiveError> {
        if self.input_limit != FILE_INPUT {
            return Err(ArchiveError::Limit);
        }
        self.begin_entry(name, None, false)
    }

    fn begin_entry(
        &mut self,
        name: &str,
        declared: Option<u32>,
        deflate: bool,
    ) -> Result<Vec<u8>, ArchiveError> {
        let size = declared.unwrap_or(0);
        if self.current.is_some() || self.failed {
            return Err(ArchiveError::State);
        }
        let lower = normalized_name(name).ok_or(ArchiveError::Filename)?;
        if self.names.contains(&lower) {
            return Err(ArchiveError::Filename);
        }
        if self.names.len() >= MAX_ENTRIES || (deflate && (size == 0 || size > MAX_DEFLATE_BYTES)) {
            return Err(ArchiveError::Limit);
        }
        let input = self
            .input
            .checked_add(size)
            .filter(|size| *size <= self.input_limit)
            .ok_or(ArchiveError::Limit)?;
        let offset = self.output;
        let method = if deflate { 8 } else { 0 };
        let mut header = Vec::with_capacity(30 + name.len());
        long(&mut header, 0x04034b50);
        short(&mut header, 20);
        short(&mut header, FILE_FLAGS);
        short(&mut header, method);
        short(&mut header, 0);
        short(&mut header, 33);
        header.extend_from_slice(&[0; 12]);
        short(&mut header, name.len() as u16);
        short(&mut header, 0);
        header.extend_from_slice(name.as_bytes());
        self.reserve_output(header.len() as u32)?;
        self.input = input;
        self.names.insert(lower);
        self.current = Some(Entry {
            name: name.into(),
            offset,
            declared,
            size: 0,
            encoded: 0,
            method,
            crc: crc32fast::Hasher::new(),
            compressor: deflate.then(|| {
                Box::new(CompressorOxide::new(create_comp_flags_from_zip_params(
                    3, 0, 0,
                )))
            }),
        });
        Ok(header)
    }

    // Stored input is emitted directly by the caller. Returning no bytes here
    // avoids a second WASM boundary copy for already-compressed media.
    pub fn append(&mut self, input: &[u8]) -> Result<Vec<u8>, ArchiveError> {
        if self.failed {
            return Err(ArchiveError::State);
        }
        let entry = self.current.as_mut().ok_or(ArchiveError::State)?;
        if input.len() > MAX_CHUNK {
            return Err(ArchiveError::Limit);
        }
        let length = input.len() as u32;
        if length == 0
            || entry
                .declared
                .is_some_and(|size| length > size - entry.size)
        {
            self.failed = true;
            return Err(ArchiveError::Length);
        }
        if entry.declared.is_none() {
            let Some(next) = self
                .input
                .checked_add(length)
                .filter(|size| *size <= self.input_limit)
            else {
                self.failed = true;
                return Err(ArchiveError::Limit);
            };
            self.input = next;
        }
        let mut compressed = Vec::new();
        let mut output = length;
        if let Some(compressor) = entry.compressor.as_mut() {
            let last = entry.declared == Some(entry.size + length);
            let flush = if last {
                TDEFLFlush::Finish
            } else {
                TDEFLFlush::None
            };
            let (status, consumed) = compress_to_output(compressor, input, flush, |chunk| {
                if compressed.len() + chunk.len() > MAX_CHUNK + 128 * 1024 {
                    return false;
                }
                compressed.extend_from_slice(chunk);
                true
            });
            let expected = if last {
                TDEFLStatus::Done
            } else {
                TDEFLStatus::Okay
            };
            if consumed != input.len() || status != expected {
                self.failed = true;
                return Err(ArchiveError::State);
            }
            output = compressed.len() as u32;
        }
        if let Err(error) = self.reserve_output(output) {
            self.failed = true;
            return Err(error);
        }
        let entry = self.current.as_mut().ok_or(ArchiveError::State)?;
        entry.size += length;
        entry.encoded += output;
        entry.crc.update(input);
        Ok(compressed)
    }

    pub fn end(&mut self) -> Result<Vec<u8>, ArchiveError> {
        if self.failed {
            return Err(ArchiveError::State);
        }
        let entry = self.current.as_ref().ok_or(ArchiveError::State)?;
        if entry
            .declared
            .map_or(entry.size == 0, |expected| entry.size != expected)
        {
            return Err(ArchiveError::Length);
        }
        self.reserve_output(16)?;
        let entry = self.current.take().ok_or(ArchiveError::State)?;
        let crc = entry.crc.finalize();
        let mut descriptor = Vec::with_capacity(16);
        long(&mut descriptor, 0x08074b50);
        long(&mut descriptor, crc);
        long(&mut descriptor, entry.encoded);
        long(&mut descriptor, entry.size);

        let central = &mut self.directory;
        long(central, 0x02014b50);
        short(central, 20);
        short(central, 20);
        short(central, FILE_FLAGS);
        short(central, entry.method);
        short(central, 0);
        short(central, 33);
        long(central, crc);
        long(central, entry.encoded);
        long(central, entry.size);
        short(central, entry.name.len() as u16);
        central.extend_from_slice(&[0; 12]);
        long(central, entry.offset);
        central.extend_from_slice(entry.name.as_bytes());
        Ok(descriptor)
    }

    pub fn finish(mut self) -> Result<Vec<u8>, ArchiveError> {
        if self.failed || self.current.is_some() || self.names.is_empty() {
            return Err(ArchiveError::State);
        }
        let offset = self.output;
        let size = self.directory.len() as u32;
        self.reserve_output(size + 22)?;
        let count = self.names.len() as u16;
        long(&mut self.directory, 0x06054b50);
        long(&mut self.directory, 0);
        short(&mut self.directory, count);
        short(&mut self.directory, count);
        long(&mut self.directory, size);
        long(&mut self.directory, offset);
        short(&mut self.directory, 0);
        Ok(self.directory)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn measures_unknown_length_and_rejects_overflow() {
        assert_eq!(
            Archive::default().begin_unknown("music.mp3"),
            Err(ArchiveError::Limit)
        );
        let mut archive = Archive::new(true);
        archive.begin_unknown("music.mp3").unwrap();
        archive.append(b"hello").unwrap();
        archive.append(b" world").unwrap();
        let descriptor = archive.end().unwrap();
        let crc = crc32fast::hash(b"hello world");
        assert_eq!(descriptor[4..8], crc.to_le_bytes());
        assert_eq!(descriptor[8..12], 11u32.to_le_bytes());
        assert_eq!(descriptor[12..16], 11u32.to_le_bytes());
        let directory = archive.finish().unwrap();
        assert_eq!(directory[16..20], crc.to_le_bytes());
        assert_eq!(directory[24..28], 11u32.to_le_bytes());

        let mut archive = Archive::new(true);
        archive.begin_unknown("music.mp3").unwrap();
        archive.input = FILE_INPUT;
        assert_eq!(archive.append(b"1"), Err(ArchiveError::Limit));
        assert_eq!(archive.end(), Err(ArchiveError::State));
        assert_eq!(archive.finish(), Err(ArchiveError::State));
    }

    #[test]
    fn refuses_traversal_device_names_and_collisions() {
        let mut archive = Archive::default();
        for name in [
            "../file.png",
            "/file.png",
            "C:image.png",
            "nul.txt.png",
            "LPT1",
            "foo.",
            ".",
        ] {
            assert_eq!(archive.begin(name, 0, false), Err(ArchiveError::Filename));
        }
        archive.begin("Good.png", 0, false).unwrap();
        archive.end().unwrap();
        assert_eq!(
            archive.begin("good.png", 0, false),
            Err(ArchiveError::Filename)
        );
    }

    #[test]
    fn tracks_chunk_boundaries_crc_and_output() {
        let mut archive = Archive::default();
        assert_eq!(archive.begin("x.bin", 9, false).unwrap().len(), 35);
        assert_eq!(archive.append(b"1234").unwrap().len(), 0);
        assert_eq!(archive.end(), Err(ArchiveError::Length));
        archive.append(b"56789").unwrap();
        let end = archive.end().unwrap();
        assert_eq!(&end[4..8], &0xcbf43926u32.to_le_bytes());
        assert_eq!(archive.finish().unwrap().len(), 73);
    }

    #[test]
    fn file_archive_accepts_a_large_entry_and_deflates_many_chunks() {
        let mut large = Archive::new(true);
        let mut bounded = Archive::default();
        let bytes = vec![b'x'; 1024 * 1024];
        let length = 27 * bytes.len() as u32;
        assert_eq!(
            bounded.begin("large.txt", length, true),
            Err(ArchiveError::Limit)
        );
        large.begin("large.txt", length, true).unwrap();
        let mut output = Vec::new();
        for _ in 0..27 {
            output.extend(large.append(&bytes).unwrap());
        }
        large.end().unwrap();
        large.finish().unwrap();
        assert!(output.len() < 128 * 1024);
        let unpacked =
            miniz_oxide::inflate::decompress_to_vec_with_limit(&output, length as usize).unwrap();
        assert_eq!(unpacked.len(), length as usize);
        assert!(unpacked.iter().all(|byte| *byte == b'x'));
    }

    #[test]
    fn emits_raw_deflate_for_small_text() {
        let mut archive = Archive::default();
        let text = b"abcdef".repeat(1024);
        archive.begin("x.css", text.len() as u32, true).unwrap();
        let output = archive.append(&text).unwrap();
        assert!(output.len() < text.len());
        assert_eq!(
            miniz_oxide::inflate::decompress_to_vec(&output).unwrap(),
            text
        );
        archive.end().unwrap();
        assert!(archive.finish().is_ok());
    }
}
