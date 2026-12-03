#![forbid(unsafe_code)]

use std::collections::BTreeSet;

const MAX_ENTRIES: usize = 200;
const MAX_INPUT: u32 = 25 * 1024 * 1024;
const MAX_OUTPUT: u32 = MAX_INPUT + 128 * 1024;
const MAX_CHUNK: usize = 1024 * 1024;
pub const MAX_DEFLATE_BYTES: u32 = 256 * 1024;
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
    size: u32,
    remaining: u32,
    encoded: u32,
    method: u16,
    crc: crc32fast::Hasher,
}

#[derive(Default)]
pub struct Archive {
    names: BTreeSet<String>,
    current: Option<Entry>,
    directory: Vec<u8>,
    input: u32,
    output: u32,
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
    fn reserve_output(&mut self, len: u32) -> Result<(), ArchiveError> {
        self.output = self
            .output
            .checked_add(len)
            .filter(|size| *size <= MAX_OUTPUT)
            .ok_or(ArchiveError::Limit)?;
        Ok(())
    }

    pub fn begin(&mut self, name: &str, size: u32, deflate: bool) -> Result<Vec<u8>, ArchiveError> {
        if self.current.is_some() {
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
            .filter(|size| *size <= MAX_INPUT)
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
            size,
            remaining: size,
            encoded: 0,
            method,
            crc: crc32fast::Hasher::new(),
        });
        Ok(header)
    }

    // Stored input is emitted directly by the caller. Returning no bytes here
    // avoids a second WASM boundary copy for already-compressed media.
    pub fn append(&mut self, input: &[u8]) -> Result<Vec<u8>, ArchiveError> {
        let entry = self.current.as_ref().ok_or(ArchiveError::State)?;
        if input.len() > MAX_CHUNK {
            return Err(ArchiveError::Limit);
        }
        let length = input.len() as u32;
        if length > entry.remaining
            || (entry.method == 8 && (length != entry.size || length != entry.remaining))
        {
            return Err(ArchiveError::Length);
        }
        let compressed = if entry.method == 8 {
            miniz_oxide::deflate::compress_to_vec(input, 3)
        } else {
            Vec::new()
        };
        let output = if entry.method == 8 {
            compressed.len() as u32
        } else {
            length
        };
        self.reserve_output(output)?;
        let entry = self.current.as_mut().ok_or(ArchiveError::State)?;
        entry.remaining -= length;
        entry.encoded += output;
        entry.crc.update(input);
        Ok(compressed)
    }

    pub fn end(&mut self) -> Result<Vec<u8>, ArchiveError> {
        let entry = self.current.as_ref().ok_or(ArchiveError::State)?;
        if entry.remaining != 0 {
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
        if self.current.is_some() || self.names.is_empty() {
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
