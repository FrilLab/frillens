#![no_main]

use frillens_binary::inspect_font;
use libfuzzer_sys::fuzz_target;

fuzz_target!(|data: &[u8]| {
    let _ = inspect_font(data);
});
