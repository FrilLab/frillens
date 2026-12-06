#![forbid(unsafe_code)]

use frillens_archive::{Archive, ArchiveError};
use miniz_oxide::inflate::decompress_to_vec;
use proptest::prelude::*;

fn bounded_config() -> ProptestConfig {
    ProptestConfig {
        cases: 64,
        max_shrink_iters: 256,
        failure_persistence: None,
        ..ProptestConfig::default()
    }
}

/// Minimal independent ZIP32 decoder verifying local header, CRC32, payload, and EOCD.
fn decode_single_entry_zip(zip: &[u8]) -> Result<(String, Vec<u8>), &'static str> {
    if zip.len() < 30 + 22 {
        return Err("zip too short");
    }
    if &zip[0..4] != b"PK\x03\x04" {
        return Err("missing local file header signature");
    }
    let flags = u16::from_le_bytes([zip[6], zip[7]]);
    let method = u16::from_le_bytes([zip[8], zip[9]]);
    let name_len = u16::from_le_bytes([zip[26], zip[27]]) as usize;
    let extra_len = u16::from_le_bytes([zip[28], zip[29]]) as usize;
    let data_start = 30 + name_len + extra_len;
    if data_start > zip.len() {
        return Err("local header overflows zip");
    }
    let name = std::str::from_utf8(&zip[30..30 + name_len])
        .map_err(|_| "non-utf8 filename")?
        .to_string();

    // Locate EOCD at tail (no archive comment)
    let eocd_pos = zip.len() - 22;
    if &zip[eocd_pos..eocd_pos + 4] != b"PK\x05\x06" {
        return Err("missing EOCD signature");
    }
    let cd_offset = u32::from_le_bytes([
        zip[eocd_pos + 16],
        zip[eocd_pos + 17],
        zip[eocd_pos + 18],
        zip[eocd_pos + 19],
    ]) as usize;
    if cd_offset + 46 > eocd_pos || &zip[cd_offset..cd_offset + 4] != b"PK\x01\x02" {
        return Err("invalid central directory");
    }

    let expected_crc = u32::from_le_bytes([
        zip[cd_offset + 16],
        zip[cd_offset + 17],
        zip[cd_offset + 18],
        zip[cd_offset + 19],
    ]);
    let comp_size = u32::from_le_bytes([
        zip[cd_offset + 20],
        zip[cd_offset + 21],
        zip[cd_offset + 22],
        zip[cd_offset + 23],
    ]) as usize;
    let uncomp_size = u32::from_le_bytes([
        zip[cd_offset + 24],
        zip[cd_offset + 25],
        zip[cd_offset + 26],
        zip[cd_offset + 27],
    ]) as usize;

    let data_end = data_start + comp_size;
    if data_end > cd_offset {
        return Err("compressed payload overflows central directory");
    }
    // Verify data descriptor presence if bit 3 is set
    if (flags & (1 << 3)) != 0
        && (data_end + 16 > cd_offset || &zip[data_end..data_end + 4] != b"PK\x07\x08")
    {
        return Err("missing data descriptor");
    }

    let raw = &zip[data_start..data_end];
    let decoded = match method {
        0 => raw.to_vec(),
        8 => decompress_to_vec(raw).map_err(|_| "raw deflate decode failed")?,
        _ => return Err("unexpected compression method"),
    };
    if decoded.len() != uncomp_size {
        return Err("decoded size mismatch");
    }
    if crc32fast::hash(&decoded) != expected_crc {
        return Err("crc32 mismatch");
    }
    Ok((name, decoded))
}

proptest! {
    #![proptest_config(bounded_config())]

    #[test]
    fn archive_rejects_traversal_and_unsafe_filenames(
        bad_name in prop_oneof![
            (prop::sample::select(vec!["../", "..\\", "/", "\\", "."]), "[a-zA-Z0-9._-]{0,20}")
                .prop_map(|(p, s)| format!("{p}{s}")),
            (
                prop::sample::select(vec!["CON", "PRN", "AUX", "NUL", "COM1", "COM9", "LPT1", "LPT9"]),
                prop::option::of("[a-z]{1,4}"),
            )
                .prop_map(|(dev, ext)| match ext {
                    Some(e) => format!("{dev}.{e}"),
                    None => dev.to_string(),
                }),
        ],
    ) {
        let mut archive = Archive::new(false);
        let res = archive.begin(&bad_name, 4, false);
        prop_assert_eq!(res, Err(ArchiveError::Filename));
    }

    #[test]
    fn archive_roundtrips_and_decodes_independently(
        stem in "[a-zA-Z][a-zA-Z0-9_-]{1,16}",
        ext in prop::sample::select(vec!["bin", "txt", "png", "svg"]),
        payload in prop::collection::vec(any::<u8>(), 1..2048),
        deflate in any::<bool>(),
        file_backed in any::<bool>(),
        chunk_size in 1usize..256,
    ) {
        let name = format!("{stem}.{ext}");
        let mut archive = Archive::new(file_backed);
        let mut out = Vec::new();
        out.extend(archive.begin(&name, payload.len() as u32, deflate).unwrap());
        for chunk in payload.chunks(chunk_size.max(1)) {
            let encoded = archive.append(chunk).unwrap();
            if deflate {
                out.extend(encoded);
            } else {
                prop_assert!(encoded.is_empty());
                out.extend(chunk);
            }
        }
        out.extend(archive.end().unwrap());
        out.extend(archive.finish().unwrap());

        let (decoded_name, decoded_bytes) = decode_single_entry_zip(&out).unwrap();
        prop_assert_eq!(decoded_name, name);
        prop_assert_eq!(decoded_bytes, payload);
    }

    #[test]
    fn archive_rejects_case_insensitive_duplicates_and_mismatched_lengths(
        stem in "[a-z]{3,10}",
        payload in prop::collection::vec(any::<u8>(), 1..64),
    ) {
        let mut archive = Archive::new(false);
        let name_lower = format!("{stem}.bin");
        let name_upper = format!("{}.BIN", stem.to_ascii_uppercase());
        archive.begin(&name_lower, payload.len() as u32, false).unwrap();
        archive.append(&payload).unwrap();
        archive.end().unwrap();

        // Duplicate differing only by case must be rejected.
        prop_assert_eq!(
            archive.begin(&name_upper, 1, false),
            Err(ArchiveError::Filename)
        );

        // Length mismatch must fail and poison subsequent finish.
        let mut bad = Archive::new(false);
        bad.begin("mismatch.bin", (payload.len() as u32) + 1, false).unwrap();
        bad.append(&payload).unwrap();
        prop_assert_eq!(bad.end(), Err(ArchiveError::Length));
        prop_assert_eq!(bad.finish(), Err(ArchiveError::State));
    }
}
