use crate::Status;

const KTX2_MAGIC: [u8; 12] = [
    0xab, 0x4b, 0x54, 0x58, 0x20, 0x32, 0x30, 0xbb, 0x0d, 0x0a, 0x1a, 0x0a,
];
const MAX_KTX2_DIM: u32 = 65_536;
const MAX_KTX2_LEVELS: u32 = 32;
const MAX_KTX2_LAYERS: u32 = 2048;
const MAX_KTX2_DEPTH: u32 = 4096;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Ktx2HeaderInfo {
    pub vk_format: u32,
    pub type_size: u32,
    pub width: u32,
    pub height: u32,
    pub depth: u32,
    pub layers: u32,
    pub faces: u32,
    pub levels: u32,
    pub supercompression: u32,
    pub compressed_bytes: u64,
    pub decoded_rgba_estimate: u64,
    pub status: Status,
}

fn read_u32(bytes: &[u8], offset: usize) -> Option<u32> {
    Some(u32::from_le_bytes(
        bytes.get(offset..offset + 4)?.try_into().ok()?,
    ))
}

fn read_u64(bytes: &[u8], offset: usize) -> Option<u64> {
    Some(u64::from_le_bytes(
        bytes.get(offset..offset + 8)?.try_into().ok()?,
    ))
}

/// Validates a KTX2 header, DFD/KVD/SGD byte ranges, and level index table
/// using checked arithmetic and overlap checks. Works on bounded prefixes
/// (at least 80 + levels * 24 bytes) when `total_file_len` is provided.
pub fn inspect_ktx2_header(bytes: &[u8], total_file_len: u64) -> Result<Ktx2HeaderInfo, Status> {
    if bytes.len() < 80 {
        return Err(Status::Incomplete);
    }
    if bytes[0..12] != KTX2_MAGIC {
        return Err(Status::Invalid);
    }
    let vk_format = read_u32(bytes, 12).ok_or(Status::Invalid)?;
    let type_size = read_u32(bytes, 16).ok_or(Status::Invalid)?;
    let width = read_u32(bytes, 20).ok_or(Status::Invalid)?;
    let height = read_u32(bytes, 24).ok_or(Status::Invalid)?;
    let depth = read_u32(bytes, 28).ok_or(Status::Invalid)?;
    let layers = read_u32(bytes, 32).ok_or(Status::Invalid)?;
    let faces = read_u32(bytes, 36).ok_or(Status::Invalid)?;
    let levels = read_u32(bytes, 40).ok_or(Status::Invalid)?;
    let supercompression = read_u32(bytes, 44).ok_or(Status::Invalid)?;

    let dfd_offset = u64::from(read_u32(bytes, 48).ok_or(Status::Invalid)?);
    let dfd_len = u64::from(read_u32(bytes, 52).ok_or(Status::Invalid)?);
    let kvd_offset = u64::from(read_u32(bytes, 56).ok_or(Status::Invalid)?);
    let kvd_len = u64::from(read_u32(bytes, 60).ok_or(Status::Invalid)?);
    let sgd_offset = read_u64(bytes, 64).ok_or(Status::Invalid)?;
    let sgd_len = read_u64(bytes, 72).ok_or(Status::Invalid)?;

    if width == 0
        || height == 0
        || width > MAX_KTX2_DIM
        || height > MAX_KTX2_DIM
        || depth > MAX_KTX2_DEPTH
        || layers > MAX_KTX2_LAYERS
        || !matches!(faces, 0 | 1 | 6)
        || levels > MAX_KTX2_LEVELS
        || type_size == 0
    {
        return Err(Status::Invalid);
    }

    let level_count = levels.max(1) as usize;
    let index_end = 80usize
        .checked_add(level_count.checked_mul(24).ok_or(Status::Limit)?)
        .ok_or(Status::Limit)?;
    if bytes.len() < index_end {
        return Err(Status::Incomplete);
    }

    let bound = total_file_len.max(bytes.len() as u64);
    let mut spans: Vec<(u64, u64)> = Vec::with_capacity(level_count + 3);
    for (off, len) in [
        (dfd_offset, dfd_len),
        (kvd_offset, kvd_len),
        (sgd_offset, sgd_len),
    ] {
        if len > 0 {
            let end = off.checked_add(len).ok_or(Status::Invalid)?;
            if off < index_end as u64 || end > bound {
                return Err(Status::Invalid);
            }
            spans.push((off, end));
        }
    }

    let mut compressed_bytes = 0u64;
    let mut decoded_rgba_estimate = 0u64;
    let eff_layers = u64::from(layers.max(1));
    let eff_faces = u64::from(faces.max(1));
    let eff_depth = u64::from(depth.max(1));

    for level in 0..level_count {
        let entry = 80 + level * 24;
        let off = read_u64(bytes, entry).ok_or(Status::Invalid)?;
        let len = read_u64(bytes, entry + 8).ok_or(Status::Invalid)?;
        let uncomp = read_u64(bytes, entry + 16).ok_or(Status::Invalid)?;
        if len == 0 {
            return Err(Status::Invalid);
        }
        let end = off.checked_add(len).ok_or(Status::Invalid)?;
        if off < index_end as u64 || end > bound {
            return Err(Status::Invalid);
        }
        if supercompression == 0 && uncomp != 0 && uncomp != len {
            return Err(Status::Invalid);
        }
        spans.push((off, end));
        compressed_bytes = compressed_bytes.checked_add(len).ok_or(Status::Limit)?;

        let mw = u64::from((width >> level).max(1));
        let mh = u64::from((height >> level).max(1));
        let level_rgba = mw
            .saturating_mul(mh)
            .saturating_mul(4)
            .saturating_mul(eff_layers)
            .saturating_mul(eff_faces)
            .saturating_mul(eff_depth);
        decoded_rgba_estimate = decoded_rgba_estimate.saturating_add(level_rgba);
    }

    // Verify no overlapping byte ranges
    spans.sort_unstable_by_key(|&(s, _)| s);
    for pair in spans.windows(2) {
        if pair[0].1 > pair[1].0 {
            return Err(Status::Invalid);
        }
    }

    Ok(Ktx2HeaderInfo {
        vk_format,
        type_size,
        width,
        height,
        depth: depth.max(1),
        layers: layers.max(1),
        faces: faces.max(1),
        levels: levels.max(1),
        supercompression,
        compressed_bytes,
        decoded_rgba_estimate,
        status: Status::Valid,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn minimal_ktx2(width: u32, height: u32, mip_off: u64, mip_len: u64) -> Vec<u8> {
        let mut buf = vec![0u8; 256];
        buf[0..12].copy_from_slice(&KTX2_MAGIC);
        buf[12..16].copy_from_slice(&37u32.to_le_bytes()); // R8G8B8A8_UNORM
        buf[16..20].copy_from_slice(&1u32.to_le_bytes());
        buf[20..24].copy_from_slice(&width.to_le_bytes());
        buf[24..28].copy_from_slice(&height.to_le_bytes());
        buf[36..40].copy_from_slice(&1u32.to_le_bytes()); // faces
        buf[40..44].copy_from_slice(&1u32.to_le_bytes()); // levels
        // Level 0 at offset 80
        buf[80..88].copy_from_slice(&mip_off.to_le_bytes());
        buf[88..96].copy_from_slice(&mip_len.to_le_bytes());
        buf[96..104].copy_from_slice(&mip_len.to_le_bytes());
        buf
    }

    #[test]
    fn validates_ktx2_level_ranges_and_rejects_overlap_or_oob() {
        let ok = minimal_ktx2(4, 4, 128, 64);
        let info = inspect_ktx2_header(&ok, ok.len() as u64).unwrap();
        assert_eq!(info.width, 4);
        assert_eq!(info.height, 4);
        assert_eq!(info.compressed_bytes, 64);
        assert_eq!(info.decoded_rgba_estimate, 64);

        // Out of bounds mip
        let oob = minimal_ktx2(4, 4, 240, 64);
        assert_eq!(
            inspect_ktx2_header(&oob, oob.len() as u64),
            Err(Status::Invalid)
        );

        // Offset inside level index
        let overlap = minimal_ktx2(4, 4, 84, 64);
        assert_eq!(
            inspect_ktx2_header(&overlap, overlap.len() as u64),
            Err(Status::Invalid)
        );
    }
}
