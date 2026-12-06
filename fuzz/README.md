# FrilLens Rust Parser Fuzzing (`cargo-fuzz`)

This directory contains an isolated `cargo-fuzz` harness for high-risk binary parsers in `frillens-binary` and ZIP32 archive writing in `frillens-archive`.

It is explicitly excluded from the root Cargo workspace (`exclude = ["fuzz"]`) so `libfuzzer-sys` is never compiled into production WASM builds or routine PR checks.

## Targets

- `fuzz_hdr` — Radiance HDR header and incremental scanline preview decoder
- `fuzz_ktx2` — KTX2 header and mip level range validator
- `fuzz_iso` — ISO Base Media (MP4/MOV/M4A) streaming validator
- `fuzz_glb` — GLB binary container layout validator
- `fuzz_font` — SFNT / WOFF font metadata inspector
- `fuzz_raster` — Raster header and streaming validator (PNG/JPEG/WebP/GIF/AVIF)
- `fuzz_archive` — ZIP32 archive writer and filename sanitizer

## Local Execution

`cargo-fuzz` requires a Rust nightly toolchain and `cargo-fuzz`:

```bash
rustup toolchain install nightly
cargo +nightly install cargo-fuzz --locked
node fuzz/generate-corpus.mjs
cargo +nightly fuzz run fuzz_hdr fuzz/corpus/fuzz_hdr -- -max_total_time=30 -rss_limit_mb=512
```

## Regression Workflow

- Treat any crash, panic, OOM, or sanitizer finding as an actionable defect.
- Minimize reproducing inputs (`cargo +nightly fuzz tmin <target> <artifact>`), fix the parser, and add a permanent deterministic unit/proptest regression case in `crates/frillens-binary` or `crates/frillens-archive`.
- Passing fuzz runs increase confidence but do not constitute proof of complete parser correctness.
