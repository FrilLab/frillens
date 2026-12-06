#![no_main]

use frillens_binary::{HdrPreviewDecoder, parse_hdr_header};
use libfuzzer_sys::fuzz_target;

fuzz_target!(|data: &[u8]| {
    let _ = parse_hdr_header(data);
    if let Ok(mut decoder) = HdrPreviewDecoder::new(64, 64) {
        if decoder.push(data).is_ok() {
            let _ = decoder.finish();
            let rgba = decoder.take_rgba_f32();
            assert!(rgba.len() <= 64 * 64 * 4);
        }
    }
});
