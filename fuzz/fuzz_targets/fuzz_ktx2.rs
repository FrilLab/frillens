#![no_main]

use frillens_binary::inspect_ktx2_header;
use libfuzzer_sys::fuzz_target;

fuzz_target!(|data: &[u8]| {
    if data.len() < 8 {
        let _ = inspect_ktx2_header(data, data.len() as u64);
        return;
    }
    let total_len = u64::from_le_bytes(data[0..8].try_into().unwrap());
    let payload = &data[8..];
    let _ = inspect_ktx2_header(payload, total_len);
    let _ = inspect_ktx2_header(payload, payload.len() as u64);
});
