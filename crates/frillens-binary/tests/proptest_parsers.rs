#![forbid(unsafe_code)]

use frillens_binary::{
    GlbLayout, HdrPreviewDecoder, IsoValidator, Mp3Validator, RasterFormat, RasterStreamValidator,
    Status, WaveValidator, inspect_font, inspect_ktx2_header, parse_hdr_header, raster_header,
};
use proptest::prelude::*;

fn bounded_config() -> ProptestConfig {
    ProptestConfig {
        cases: 64,
        max_shrink_iters: 256,
        failure_persistence: None,
        ..ProptestConfig::default()
    }
}

fn run_iso_chunked(data: &[u8], quicktime: bool, chunk_size: usize) -> Status {
    let mut validator = IsoValidator::new(quicktime);
    for chunk in data.chunks(chunk_size.max(1)) {
        if let Err(status) = validator.push(chunk) {
            return status;
        }
    }
    validator.finish()
}

fn run_wave_chunked(data: &[u8], chunk_size: usize) -> Status {
    let mut validator = WaveValidator::default();
    for chunk in data.chunks(chunk_size.max(1)) {
        if let Err(status) = validator.push(chunk) {
            return status;
        }
    }
    validator.finish()
}

fn run_mp3_chunked(data: &[u8], chunk_size: usize) -> Status {
    let mut validator = Mp3Validator::default();
    for chunk in data.chunks(chunk_size.max(1)) {
        if let Err(status) = validator.push(chunk) {
            return status;
        }
    }
    validator.finish()
}

fn run_raster_chunked(data: &[u8], format: RasterFormat, chunk_size: usize) -> Status {
    let mut validator = RasterStreamValidator::new(format);
    for chunk in data.chunks(chunk_size.max(1)) {
        if let Err(status) = validator.push(chunk) {
            return status;
        }
    }
    validator.finish()
}

fn run_hdr_chunked(
    data: &[u8],
    target_w: u32,
    target_h: u32,
    chunk_size: usize,
) -> (Status, u32, u32, usize) {
    let Ok(mut decoder) = HdrPreviewDecoder::new(target_w, target_h) else {
        return (Status::Invalid, 0, 0, 0);
    };
    for chunk in data.chunks(chunk_size.max(1)) {
        if let Err(status) = decoder.push(chunk) {
            return (status, 0, 0, 0);
        }
    }
    let status = decoder.finish();
    let w = decoder.output_width();
    let h = decoder.output_height();
    let rgba = decoder.take_rgba_f32();
    (status, w, h, rgba.len())
}

proptest! {
    #![proptest_config(bounded_config())]

    #[test]
    fn hdr_arbitrary_bytes_never_panic_and_are_chunk_invariant(
        data in prop::collection::vec(any::<u8>(), 0..512),
        chunk_size in 1usize..64,
    ) {
        let h1 = parse_hdr_header(&data);
        let h2 = parse_hdr_header(&data);
        prop_assert_eq!(h1.is_ok(), h2.is_ok());

        let single = run_hdr_chunked(&data, 64, 64, data.len().max(1));
        let chunked = run_hdr_chunked(&data, 64, 64, chunk_size);
        prop_assert_eq!(single.0, chunked.0);
        prop_assert_eq!(single.1, chunked.1);
        prop_assert_eq!(single.2, chunked.2);
        prop_assert!(single.3 <= 64 * 64 * 4);
    }

    #[test]
    fn hdr_declared_dimensions_cannot_overflow(
        width in any::<u32>(),
        height in any::<u32>(),
    ) {
        let header = format!("#?RADIANCE\nFORMAT=32-bit_rle_rgbe\n\n-Y {height} +X {width}\n");
        let _ = parse_hdr_header(header.as_bytes());
        let (status, out_w, out_h, len) = run_hdr_chunked(header.as_bytes(), 64, 64, 13);
        // Truncated scanline payload must never become Valid.
        prop_assert_ne!(status, Status::Valid);
        prop_assert!(out_w <= 64 && out_h <= 64);
        prop_assert!(len <= 64 * 64 * 4);
    }

    #[test]
    fn ktx2_arbitrary_bytes_never_panic_and_are_deterministic(
        data in prop::collection::vec(any::<u8>(), 0..512),
        total_len in any::<u64>(),
    ) {
        let a = inspect_ktx2_header(&data, total_len);
        let b = inspect_ktx2_header(&data, total_len);
        prop_assert_eq!(a.is_ok(), b.is_ok());
        // Short buffers (< 80-byte KTX2 header) must always be rejected.
        if data.len() < 80 {
            prop_assert!(a.is_err());
        }
    }

    #[test]
    fn glb_layout_arbitrary_headers_and_chunks_never_panic(
        header in prop::collection::vec(any::<u8>(), 0..32),
        total in any::<u32>(),
        chunks in prop::collection::vec(prop::collection::vec(any::<u8>(), 0..16), 0..8),
    ) {
        let r1 = GlbLayout::new(&header, total);
        let r2 = GlbLayout::new(&header, total);
        prop_assert_eq!(r1.is_ok(), r2.is_ok());
        if let Ok(mut layout) = r1 {
            for chunk_hdr in &chunks {
                let _ = layout.chunk(chunk_hdr);
            }
            let _ = layout.finished();
        }
    }

    #[test]
    fn iso_bmff_never_panics_and_is_chunk_invariant(
        data in prop::collection::vec(any::<u8>(), 0..512),
        quicktime in any::<bool>(),
        chunk_size in 1usize..64,
    ) {
        let single = run_iso_chunked(&data, quicktime, data.len().max(1));
        let chunked = run_iso_chunked(&data, quicktime, chunk_size);
        prop_assert_eq!(single, chunked);
    }

    #[test]
    fn wave_never_panics_and_is_chunk_invariant(
        data in prop::collection::vec(any::<u8>(), 0..512),
        chunk_size in 1usize..64,
    ) {
        let single = run_wave_chunked(&data, data.len().max(1));
        let chunked = run_wave_chunked(&data, chunk_size);
        prop_assert_eq!(single, chunked);
    }

    #[test]
    fn mp3_never_panics_and_is_chunk_invariant(
        data in prop::collection::vec(any::<u8>(), 0..512),
        chunk_size in 1usize..64,
    ) {
        let single = run_mp3_chunked(&data, data.len().max(1));
        let chunked = run_mp3_chunked(&data, chunk_size);
        prop_assert_eq!(single, chunked);
    }

    #[test]
    fn raster_header_and_stream_never_panic_and_are_chunk_invariant(
        data in prop::collection::vec(any::<u8>(), 0..512),
        fmt_code in 1u8..=5u8,
        chunk_size in 1usize..64,
    ) {
        let h1 = raster_header(&data);
        let h2 = raster_header(&data);
        prop_assert_eq!(h1.is_some(), h2.is_some());

        if let Some(format) = RasterFormat::from_code(fmt_code) {
            let single = run_raster_chunked(&data, format, data.len().max(1));
            let chunked = run_raster_chunked(&data, format, chunk_size);
            prop_assert_eq!(single, chunked);
        }
    }

    #[test]
    fn font_metadata_never_panics_and_is_deterministic(
        data in prop::collection::vec(any::<u8>(), 0..512),
    ) {
        let r1 = inspect_font(&data);
        let r2 = inspect_font(&data);
        prop_assert_eq!(r1.is_ok(), r2.is_ok());
        if data.len() < 12 {
            prop_assert!(r1.is_err());
        }
    }
}
