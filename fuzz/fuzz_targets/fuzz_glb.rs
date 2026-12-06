#![no_main]

use frillens_binary::GlbLayout;
use libfuzzer_sys::fuzz_target;

fuzz_target!(|data: &[u8]| {
    if data.len() < 12 {
        let _ = GlbLayout::new(data, data.len() as u32);
        return;
    }
    if let Ok(mut layout) = GlbLayout::new(&data[0..12], data.len() as u32) {
        let mut offset = 12usize;
        while offset + 8 <= data.len() {
            match layout.chunk(&data[offset..offset + 8]) {
                Ok(chunk_len) => {
                    offset = offset.saturating_add(8).saturating_add(chunk_len as usize);
                }
                Err(_) => break,
            }
        }
        let _ = layout.finished();
    }
});
