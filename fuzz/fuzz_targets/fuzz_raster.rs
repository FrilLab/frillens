#![no_main]

use frillens_binary::{RasterFormat, RasterStreamValidator, raster_header};
use libfuzzer_sys::fuzz_target;

fuzz_target!(|data: &[u8]| {
    let _ = raster_header(data);
    if data.is_empty() {
        return;
    }
    let code = (data[0] % 5) + 1;
    if let Some(format) = RasterFormat::from_code(code) {
        let mut validator = RasterStreamValidator::new(format);
        if validator.push(&data[1..]).is_ok() {
            let _ = validator.finish();
        }
    }
});
