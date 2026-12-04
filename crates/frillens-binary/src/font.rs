use read_fonts::TableProvider;
use skrifa::{FontRef, MetadataProvider, string::StringId};
use std::{borrow::Cow, collections::BTreeSet};

const MAX_FONT: usize = 5 * 1024 * 1024;
const MAX_SFNT: usize = 8 * 1024 * 1024;
const MAX_TABLES: usize = 96;

#[derive(Debug, PartialEq, Eq)]
pub enum FontError {
    Invalid,
    Limit,
    Unsupported,
}

pub struct FontAxis {
    pub tag: String,
    pub minimum: f32,
    pub default: f32,
    pub maximum: f32,
}

pub struct FontDetails {
    pub format: &'static str,
    pub family: String,
    pub full_name: String,
    pub postscript: String,
    pub style: String,
    pub license: String,
    pub weight: u16,
    pub glyphs: u16,
    pub units_per_em: u16,
    pub ascent: i16,
    pub descent: i16,
    pub width: u16,
    pub axes: Vec<FontAxis>,
    pub sample_coverage: String,
}

fn u32_at(bytes: &[u8], offset: usize) -> Option<usize> {
    Some(u32::from_be_bytes(bytes.get(offset..offset.checked_add(4)?)?.try_into().ok()?) as usize)
}
fn u16_at(bytes: &[u8], offset: usize) -> Option<usize> {
    Some(u16::from_be_bytes(bytes.get(offset..offset.checked_add(2)?)?.try_into().ok()?) as usize)
}
fn aligned(length: usize) -> Option<usize> {
    Some(length.checked_add(3)? & !3)
}
fn table_range(
    bytes: &[u8],
    offset: usize,
    size: usize,
    directory: usize,
) -> Result<(usize, usize), FontError> {
    if offset < directory || !offset.is_multiple_of(4) {
        return Err(FontError::Invalid);
    }
    let end = offset
        .checked_add(size)
        .filter(|end| *end <= bytes.len())
        .ok_or(FontError::Invalid)?;
    Ok((offset, end))
}
fn check_overlapping(mut ranges: Vec<(usize, usize)>) -> Result<(), FontError> {
    ranges.sort_unstable();
    if ranges.windows(2).any(|pair| pair[0].1 > pair[1].0) {
        return Err(FontError::Invalid);
    }
    Ok(())
}
fn table_count(count: Option<usize>) -> Result<usize, FontError> {
    match count {
        Some(1..=MAX_TABLES) => count.ok_or(FontError::Invalid),
        Some(0) | None => Err(FontError::Invalid),
        Some(_) => Err(FontError::Limit),
    }
}

fn sfnt_format(bytes: &[u8]) -> Result<&'static str, FontError> {
    match bytes.get(..4) {
        Some(b"\0\x01\0\0") => Ok("ttf"),
        Some(b"OTTO") => Ok("otf"),
        _ => Err(FontError::Unsupported),
    }
}

fn validate_sfnt(bytes: &[u8]) -> Result<(), FontError> {
    let count = table_count(u16_at(bytes, 4))?;
    let directory = 12 + count * 16;
    let entries = bytes.get(12..directory).ok_or(FontError::Invalid)?;
    let mut ranges = Vec::with_capacity(count);
    let mut names = BTreeSet::new();
    for entry in entries.as_chunks::<16>().0 {
        if !names.insert(&entry[..4]) {
            return Err(FontError::Invalid);
        }
        let offset = u32_at(entry, 8).ok_or(FontError::Invalid)?;
        let len = u32_at(entry, 12).ok_or(FontError::Invalid)?;
        if len > 0 {
            ranges.push(table_range(bytes, offset, len, directory)?);
        }
    }
    check_overlapping(ranges)
}

fn unzip_woff(bytes: &[u8]) -> Result<Vec<u8>, FontError> {
    let flavor = bytes.get(4..8).ok_or(FontError::Invalid)?;
    sfnt_format(flavor)?;
    let count = table_count(u16_at(bytes, 12))?;
    let total = u32_at(bytes, 16).ok_or(FontError::Invalid)?;
    if total > MAX_SFNT {
        return Err(FontError::Limit);
    }
    let directory = 44 + count * 20;
    let entries = bytes.get(44..directory).ok_or(FontError::Invalid)?;
    let sfnt_dir = 12 + count * 16;
    if u32_at(bytes, 8) != Some(bytes.len()) || u16_at(bytes, 14) != Some(0) || total < sfnt_dir {
        return Err(FontError::Invalid);
    }
    let mut ranges = Vec::with_capacity(count + 2);
    let mut output = vec![0; sfnt_dir];
    output[..4].copy_from_slice(flavor);
    output[4..6].copy_from_slice(&(count as u16).to_be_bytes());
    let search = 1 << count.ilog2();
    output[6..8].copy_from_slice(&((search * 16) as u16).to_be_bytes());
    output[8..10].copy_from_slice(&(count.ilog2() as u16).to_be_bytes());
    output[10..12].copy_from_slice(&(((count - search) * 16) as u16).to_be_bytes());
    for (index, entry) in entries.as_chunks::<20>().0.iter().enumerate() {
        let offset = u32_at(entry, 4).ok_or(FontError::Invalid)?;
        let packed = u32_at(entry, 8).ok_or(FontError::Invalid)?;
        let unpacked = u32_at(entry, 12).ok_or(FontError::Invalid)?;
        let padded = aligned(unpacked).ok_or(FontError::Limit)?;
        if packed > unpacked || padded > total.saturating_sub(output.len()) {
            return Err(FontError::Invalid);
        }
        let (start, end) = table_range(bytes, offset, packed, directory)?;
        if packed > 0 {
            ranges.push((start, end));
        }
        let source = &bytes[start..end];
        let target = output.len();
        let dest = 12 + index * 16;
        output[dest..dest + 4].copy_from_slice(&entry[..4]);
        output[dest + 4..dest + 8].copy_from_slice(&entry[16..20]);
        output[dest + 8..dest + 12].copy_from_slice(&(target as u32).to_be_bytes());
        output[dest + 12..dest + 16].copy_from_slice(&(unpacked as u32).to_be_bytes());
        if packed == unpacked {
            output.extend_from_slice(source);
        } else {
            let decoded = miniz_oxide::inflate::decompress_to_vec_zlib_with_limit(source, unpacked)
                .map_err(|_| FontError::Invalid)?;
            if decoded.len() != unpacked {
                return Err(FontError::Invalid);
            }
            output.extend_from_slice(&decoded);
        }
        output.resize(target + padded, 0);
    }
    for fields in [24, 36] {
        let start = u32_at(bytes, fields).ok_or(FontError::Invalid)?;
        let length = u32_at(bytes, fields + 4).ok_or(FontError::Invalid)?;
        if length != 0 {
            ranges.push(table_range(bytes, start, length, directory)?);
        }
    }
    check_overlapping(ranges)?;
    if output.len() != total {
        return Err(FontError::Invalid);
    }
    Ok(output)
}

fn name(face: &FontRef<'_>, id: u16) -> String {
    face.localized_strings(StringId::new(id))
        .take(256)
        .find_map(|value| {
            let text: String = value
                .chars()
                .take(160)
                .filter(|ch| !ch.is_control())
                .collect();
            (!text.is_empty()).then_some(text)
        })
        .unwrap_or_default()
}

// Enumerate only a bounded number of cmap mappings. This fallback handles
// icon fonts, private-use characters and subsets without the preferred sample.
fn fallback_sample(mappings: impl Iterator<Item = (u32, u32)>, glyphs: u16) -> String {
    let mut seen = BTreeSet::new();
    mappings
        .take(65_536)
        .filter_map(|(codepoint, glyph)| {
            if glyph == 0 || glyph >= u32::from(glyphs) || !seen.insert(glyph) {
                return None;
            }
            let character = char::from_u32(codepoint)?;
            if character.is_control()
                || character.is_whitespace()
                || matches!(
                    codepoint,
                    0x00ad | 0x061c | 0x200b..=0x200f | 0x202a..=0x202e
                        | 0x2060..=0x206f | 0xfe00..=0xfe0f | 0xfeff | 0xe0100..=0xe01ef
                )
            {
                return None;
            }
            Some(character)
        })
        .take(12)
        .collect()
}

pub fn inspect_font(bytes: &[u8]) -> Result<FontDetails, FontError> {
    if bytes.len() > MAX_FONT {
        return Err(FontError::Limit);
    }
    let (data, format) = if bytes.starts_with(b"wOFF") {
        (Cow::Owned(unzip_woff(bytes)?), "woff")
    } else if bytes.starts_with(b"wOF2") {
        sfnt_format(bytes.get(4..8).ok_or(FontError::Invalid)?)?;
        table_count(u16_at(bytes, 12))?;
        if u32_at(bytes, 8) != Some(bytes.len()) || u16_at(bytes, 14) != Some(0) {
            return Err(FontError::Invalid);
        }
        let expanded = u32_at(bytes, 16).ok_or(FontError::Invalid)?;
        if expanded > MAX_SFNT {
            return Err(FontError::Limit);
        }
        let data =
            otf_fonts_woff::decode_with(bytes, &otf_fonts_woff::Options::new().max_size(MAX_SFNT))
                .map_err(|error| match error {
                    otf_fonts_woff::Error::TooLarge { .. } => FontError::Limit,
                    otf_fonts_woff::Error::Unsupported(_) => FontError::Unsupported,
                    _ => FontError::Invalid,
                })?;
        (Cow::Owned(data), "woff2")
    } else {
        (Cow::Borrowed(bytes), sfnt_format(bytes)?)
    };
    validate_sfnt(&data)?;
    let face = FontRef::new(&data).map_err(|_| FontError::Invalid)?;
    let glyphs = face.maxp().map_err(|_| FontError::Invalid)?.num_glyphs();
    let units_per_em = face.head().map_err(|_| FontError::Invalid)?.units_per_em();
    let horizontal = face.hhea().map_err(|_| FontError::Invalid)?;
    if !(16..=16_384).contains(&units_per_em) {
        return Err(FontError::Invalid);
    }
    if glyphs == 0 || glyphs > 60_000 {
        return Err(FontError::Limit);
    }
    let mut family = name(&face, 16);
    if family.is_empty() {
        family = name(&face, 1);
    }
    let mut style = name(&face, 17);
    if style.is_empty() {
        style = name(&face, 2);
    }
    let axes = face
        .axes()
        .iter()
        .take(16)
        .filter_map(|axis| {
            let tag = String::from_utf8(axis.tag().to_be_bytes().to_vec()).ok()?;
            if !tag.bytes().all(|byte| byte.is_ascii_alphanumeric())
                || ![axis.min_value(), axis.default_value(), axis.max_value()]
                    .iter()
                    .all(|v| v.is_finite())
                || !(axis.min_value() <= axis.default_value()
                    && axis.default_value() <= axis.max_value())
            {
                return None;
            }
            Some(FontAxis {
                tag,
                minimum: axis.min_value(),
                default: axis.default_value(),
                maximum: axis.max_value(),
            })
        })
        .collect();
    let charmap = face.charmap();
    let mut sample_coverage: String = "AZaz09éΩЖあア漢한글"
        .chars()
        .filter(|character| {
            charmap
                .map(*character)
                .is_some_and(|index| index.to_u32() > 0 && index.to_u32() < u32::from(glyphs))
        })
        .collect();
    if sample_coverage.is_empty() {
        sample_coverage = fallback_sample(
            charmap
                .mappings()
                .map(|(codepoint, glyph)| (codepoint, glyph.to_u32())),
            glyphs,
        );
    }
    Ok(FontDetails {
        format,
        family,
        full_name: name(&face, 4),
        postscript: name(&face, 6),
        style,
        license: name(&face, 13),
        weight: face.os2().map_or(400, |table| table.us_weight_class()),
        glyphs,
        units_per_em,
        ascent: horizontal.ascender().to_i16(),
        descent: horizontal.descender().to_i16(),
        width: face.os2().map_or(5, |table| table.us_width_class()),
        axes,
        sample_coverage,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn reads_generated_sfnt_and_woff_metadata() {
        for (bytes, format) in [
            (
                include_bytes!("../../../scripts/fixtures/fixture.ttf").as_slice(),
                "ttf",
            ),
            (
                include_bytes!("../../../scripts/fixtures/fixture.woff").as_slice(),
                "woff",
            ),
            (
                include_bytes!("../../../scripts/fixtures/fixture.woff2").as_slice(),
                "woff2",
            ),
        ] {
            let parsed = inspect_font(bytes).unwrap();
            assert_eq!(parsed.format, format);
            assert_eq!(parsed.family, "FrilLens Fixture");
            assert_eq!(parsed.weight, 400);
            assert_eq!(parsed.glyphs, 5);
            assert_eq!(parsed.sample_coverage, "A0");
            if format == "woff2" {
                assert_eq!(parsed.axes.len(), 1);
                assert_eq!(parsed.axes[0].tag, "wght");
                assert_eq!(parsed.axes[0].maximum, 900.0);
            }
        }
    }

    #[test]
    fn samples_private_use_and_other_mapped_glyphs_without_fallback() {
        let mappings = [
            (0x20, 1),
            (0xe000, 2),
            (0xe001, 2),
            (0xe002, 3),
            (0xe003, 0),
            (0xe004, 9),
            (0x1f600, 4),
        ];
        assert_eq!(
            fallback_sample(mappings.into_iter(), 5),
            "\u{e000}\u{e002}\u{1f600}"
        );
        assert_eq!(
            fallback_sample(
                (0xe100..0xe140)
                    .enumerate()
                    .map(|(i, cp)| (cp, i as u32 + 1)),
                65
            )
            .chars()
            .count(),
            12
        );
    }

    #[test]
    fn rejects_out_of_bounds_tables_and_large_woff_expansion() {
        let mut ttf = [0; 28];
        ttf[..6].copy_from_slice(b"\0\x01\0\0\0\x01");
        ttf[20..24].copy_from_slice(&u32::MAX.to_be_bytes());
        ttf[24..28].copy_from_slice(&3u32.to_be_bytes());
        assert!(matches!(inspect_font(&ttf), Err(FontError::Invalid)));
        let mut woff = [0; 44];
        woff[..8].copy_from_slice(b"wOFF\0\x01\0\0");
        woff[12..14].copy_from_slice(&1u16.to_be_bytes());
        woff[16..20].copy_from_slice(&((MAX_SFNT as u32) + 1).to_be_bytes());
        assert!(matches!(inspect_font(&woff), Err(FontError::Limit)));
    }
}
