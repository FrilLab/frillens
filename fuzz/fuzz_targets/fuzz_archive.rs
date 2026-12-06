#![no_main]

use frillens_archive::Archive;
use libfuzzer_sys::fuzz_target;

fuzz_target!(|data: &[u8]| {
    if data.len() < 4 {
        return;
    }
    let file_backed = (data[0] & 1) != 0;
    let deflate = (data[0] & 2) != 0;
    let name_len = (data[1] as usize).min(data.len().saturating_sub(2));
    let name = String::from_utf8_lossy(&data[2..2 + name_len]);
    let payload = &data[2 + name_len..];

    let mut archive = Archive::new(file_backed);
    if archive.begin(&name, payload.len() as u32, deflate).is_ok() {
        if !payload.is_empty() && archive.append(payload).is_ok() {
            if archive.end().is_ok() {
                let _ = archive.finish();
            }
        }
    }
});
