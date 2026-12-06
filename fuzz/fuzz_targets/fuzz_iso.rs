#![no_main]

use frillens_binary::IsoValidator;
use libfuzzer_sys::fuzz_target;

fuzz_target!(|data: &[u8]| {
    if data.is_empty() {
        return;
    }
    let quicktime = (data[0] & 1) != 0;
    let payload = &data[1..];
    let mut validator = IsoValidator::new(quicktime);
    if validator.push(payload).is_ok() {
        let _ = validator.finish();
    }
});
