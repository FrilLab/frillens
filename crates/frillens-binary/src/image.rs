#[derive(Default)]
pub struct RasterHeader {
    pub bit_depth: u8,
    pub alpha: Option<bool>,
    pub frames: u32,
    pub srgb: bool,
}

pub fn raster_header(bytes: &[u8]) -> Option<RasterHeader> {
    if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        return png(bytes);
    }
    if bytes.starts_with(b"\xff\xd8") {
        return jpeg(&bytes[2..]);
    }
    if bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP") {
        return webp(bytes);
    }
    None
}

fn png(bytes: &[u8]) -> Option<RasterHeader> {
    if bytes.get(8..16) != Some(b"\0\0\0\x0dIHDR") || bytes.len() < 33 {
        return None;
    }
    let color = bytes[25];
    if !matches!(color, 0 | 2 | 3 | 4 | 6) {
        return None;
    }
    let mut info = RasterHeader {
        bit_depth: bytes[24],
        alpha: matches!(color, 4 | 6).then_some(true),
        ..RasterHeader::default()
    };
    let mut cursor = 33usize;
    for _ in 0..128 {
        let Some(header) = bytes.get(cursor..cursor.checked_add(8)?) else {
            break;
        };
        let len = u32::from_be_bytes(header[..4].try_into().ok()?) as usize;
        let start = cursor.checked_add(8)?;
        if &header[4..] == b"IDAT" {
            info.alpha = Some(info.alpha.unwrap_or(false));
            break;
        }
        let end = start.checked_add(len)?;
        cursor = end.checked_add(4)?;
        if cursor > bytes.len() {
            break;
        }
        match &header[4..] {
            b"tRNS" if matches!(color, 0 | 2 | 3) && len > 0 => info.alpha = Some(true),
            b"acTL" if len == 8 => {
                info.frames = u32::from_be_bytes(bytes[start..start + 4].try_into().ok()?)
            }
            b"sRGB" if len == 1 => info.srgb = true,
            _ => {}
        }
    }
    Some(info)
}

fn jpeg(mut bytes: &[u8]) -> Option<RasterHeader> {
    for _ in 0..256 {
        if bytes.first() != Some(&0xff) {
            break;
        }
        let marker_at = bytes.iter().position(|byte| *byte != 0xff)?;
        let marker = bytes[marker_at];
        bytes = &bytes[marker_at + 1..];
        match marker {
            0xd9 | 0xda => break,
            0x01 | 0xd0..=0xd7 => continue,
            _ => {}
        }
        let len = u16::from_be_bytes(bytes.get(..2)?.try_into().ok()?) as usize;
        let segment = bytes.get(..len)?;
        if len < 2 {
            break;
        }
        if matches!(marker, 0xc0..=0xc3 | 0xc5..=0xc7 | 0xc9..=0xcb | 0xcd..=0xcf) && len >= 8 {
            return Some(RasterHeader {
                bit_depth: segment[2],
                alpha: Some(false),
                ..RasterHeader::default()
            });
        }
        bytes = &bytes[len..];
    }
    None
}

fn webp(bytes: &[u8]) -> Option<RasterHeader> {
    let alpha = match bytes.get(12..16)? {
        b"VP8X" if bytes.len() >= 30 => bytes[20] & 0x10 != 0,
        b"VP8L" if bytes.get(20) == Some(&0x2f) => bytes.get(24)? & 0x10 != 0,
        b"VP8 " if bytes.get(23..26) == Some(b"\x9d\x01\x2a") => false,
        _ => return None,
    };
    Some(RasterHeader {
        bit_depth: 8,
        alpha: Some(alpha),
        ..RasterHeader::default()
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_png_header_and_refuses_short_headers() {
        let bytes = b"\x89PNG\r\n\x1a\n\0\0\0\x0dIHDR\0\0\0\x01\0\0\0\x01\x08\x06\0\0\0\0\0\0\0";
        assert_eq!(raster_header(bytes).unwrap().alpha, Some(true));
        for length in 0..bytes.len() {
            assert!(raster_header(&bytes[..length]).is_none());
        }
    }
}
