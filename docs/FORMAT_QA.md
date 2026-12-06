# Release format QA matrix (#5)

This is an acceptance target and evidence ledger, not a claim that all formats pass. Source of truth: `types/asset.ts`, `lib/assets/dom.ts`, `lib/assets/classify.ts`, `lib/assets/extended-formats.ts`, existing readers and export policy. Quick Popup and docked Side Panel are the public surfaces. Full is an internal compatibility target.

Record candidate SHA, package SHA-256, Chrome/OS, fixture provenance/license, URL origin, observed versus accepted byte count, result and evidence link. For every extension alias run an actual matching file; renaming another format is a negative test only.

- V = expected validated original download for admitted complete bytes. Verify original SHA-256. S = explicitly labeled sanitized/reconstructed SVG export where applicable (not original bytes). U = extended format candidate, consented native original only if eligible; not Verified and not a decoder promise. Blocked = metadata only, no protected/segmented reconstruction.
- A dash in Export means no additional transformed output promised; original/ZIP rules still apply.
- Record each capability independently (D detection, V validation/trust, P preview, O original, E transformed export, Z ZIP). Use PASS / FAIL / NOT TESTED / EXPECTED BLOCK / N/A, with reason and evidence. All rows below begin NOT TESTED for the new release candidate.

| Extension(s) | Format | Original policy | Preview/Inspect target | Transformed Export | Cases | RC result / evidence |
|---|---|---|---|---|---|---|
| png | PNG | V | native + channel | PNG/JPEG/WebP | static, APNG chunks | NOT TESTED |
| jpg, jpeg | JPEG | V | native + channel | PNG/JPEG/WebP | EXIF, progressive | NOT TESTED |
| webp | WebP | V | native + channel | PNG/JPEG/WebP (static) | lossy/lossless, alpha, animated | NOT TESTED |
| gif | GIF | V | native + frames | frame PNG | single and multi-frame | NOT TESTED |
| apng, png | APNG | V | native + frames | frame PNG | disposal, alpha | NOT TESTED |
| avif | AVIF | V | native / frames if supported | PNG/JPEG/WebP (static), frame PNG | static and sequence | NOT TESTED |
| bmp | BMP | V | native if supported | PNG/JPEG/WebP (static) | bit depth | NOT TESTED |
| ico | ICO | V | native if supported | PNG/JPEG/WebP (static) | multiple sizes | NOT TESTED |
| svg | SVG | V/S | safe SVG | snapshot PNG where offered | inline, external, sprite, active-content rejection | NOT TESTED |
| mp4 | MP4 | V | codec-dependent playback | — | large-file stream, encrypted rejection | NOT TESTED |
| webm | WebM | V | codec-dependent playback | — | EBML structure | NOT TESTED |
| mov | MOV | V | codec-dependent playback | — | large-file stream | NOT TESTED |
| mp3 | MP3 | V | codec-dependent playback | — | large-file stream | NOT TESTED |
| wav | WAV | V | codec-dependent playback | — | PCM/float, large-file stream | NOT TESTED |
| m4a | M4A | V | codec-dependent playback | — | large-file stream | NOT TESTED |
| ogg | OGG | V | codec-dependent playback | — | ordinary container | NOT TESTED |
| flac | FLAC | V | codec-dependent playback | — | ordinary container | NOT TESTED |
| glb | GLB | V | admitted model (adaptive render plan) | — | same-origin/CDN, Blob, Meshopt, Draco, Basis (GPU-compressed ASTC/BC7/ETC2/S3TC + RGBA fallback), quantization, WebP, transmission, volume, sheen, specular, anisotropy; AnisotropyBarnLamp GLB | NOT TESTED |
| gltf | glTF | V | self-contained or observed-dependency model | — | same-origin/CDN, Blob, observed `.bin`/PNG/JPEG/WebP/KTX2 bundled locally; unobserved/credential/traversal refs refused; AnisotropyBarnLamp glTF+PNG+BIN & glTF+KTX2+BIN | NOT TESTED |
| ktx2 | KTX2 | V | supported 2D/mips (GPU-compressed + RGBA fallback) | snapshot PNG | RGBA8, ETC1S, UASTC, CDN, prefix/level-index validation | NOT TESTED |
| hdr | HDR | V | incremental scanline exposure/channel (environment) | snapshot PNG (original remains `.hdr`) | Radiance (`Cannon_Exterior.hdr` 1024×512 RLE, mixed RLE/raw, 4K downsampling, CDN, relaxed HDR MIME) | NOT TESTED |
| ttf | TTF | V | font sample | — | family and variable axes | NOT TESTED |
| otf | OTF | V | font sample | — | font family | NOT TESTED |
| woff | WOFF | V | font sample | — | font family | NOT TESTED |
| woff2 | WOFF2 | V | font sample | — | supported WOFF2, external font | NOT TESTED |
| heic | HEIC | U | not promised | — | HEIC | NOT TESTED |
| heif | HEIF | U | not promised | — | HEIF | NOT TESTED |
| tif, tiff | TIFF | U | not promised | — | TIFF | NOT TESTED |
| jxl | JPEG XL | U | not promised | — | JXL | NOT TESTED |
| jp2, j2k, j2c | JPEG 2000 | U | not promised | — | each suffix | NOT TESTED |
| psd | PSD | U | not promised | — | PSD | NOT TESTED |
| dng | DNG | U | not promised | — | raw | NOT TESTED |
| cr2 | CR2 | U | not promised | — | raw | NOT TESTED |
| cr3 | CR3 | U | not promised | — | raw | NOT TESTED |
| nef | NEF | U | not promised | — | raw | NOT TESTED |
| arw | ARW | U | not promised | — | raw | NOT TESTED |
| avi | AVI | U | not promised | — | AVI | NOT TESTED |
| wmv | WMV | U | not promised | — | ASF | NOT TESTED |
| mkv | MKV | U | not promised | — | Matroska | NOT TESTED |
| m4v | M4V | U | not promised | — | M4V | NOT TESTED |
| flv | FLV | U | not promised | — | FLV | NOT TESTED |
| mpeg, mpg | MPEG | U | not promised | — | each suffix | NOT TESTED |
| 3gp | 3GP | U | not promised | — | 3GP | NOT TESTED |
| ogv | OGV | U | not promised | — | OGV | NOT TESTED |
| mts, m2ts, ts | MPEG TS | U | not promised | — | ordinary file only; no segment assembly | NOT TESTED |
| mxf | MXF | U | not promised | — | MXF | NOT TESTED |
| aac | AAC | U | not promised | — | AAC | NOT TESTED |
| wma | WMA | U | not promised | — | WMA | NOT TESTED |
| aiff, aif, aifc | AIFF | U | not promised | — | each suffix | NOT TESTED |
| amr | AMR | U | not promised | — | AMR | NOT TESTED |
| caf | CAF | U | not promised | — | CAF | NOT TESTED |
| ac3 | AC3 | U | not promised | — | AC3 | NOT TESTED |
| mid, midi | MIDI | U | not promised | — | each suffix | NOT TESTED |
| ape | APE | U | not promised | — | APE | NOT TESTED |
| wv | WavPack | U | not promised | — | WV | NOT TESTED |
| dsf | DSF | U | not promised | — | DSF | NOT TESTED |
| dff | DFF | U | not promised | — | DFF | NOT TESTED |
| m4b | M4B | U | not promised | — | M4B | NOT TESTED |
| m3u8 | HLS | blocked | metadata only | — | no playlist assembly | NOT TESTED |
| mpd | DASH | blocked | metadata only | — | no segment assembly | NOT TESTED |

## Source and lifecycle matrix

| Case | Expected behavior | RC result / evidence |
|---|---|---|
| Same-origin HTTP(S), DOM/CSS or supported observed timing | Detect; bounded eligible acquisition | NOT TESTED |
| CDN GLB/glTF/HDR/KTX2 fetch/XHR/link, status 200/304/withheld | Unverified candidate; bounded visible-card CORS or explicit selection; original hash on successful validation | NOT TESTED |
| CDN model/texture with status 404 or 206 | Do not admit from timing alone | NOT TESTED |
| CDN model/texture CORS denied / opaque / redirect / mismatched MIME | No bypass, no Verified or unauthorized download | NOT TESTED |
| CDN model/texture unknown or positive timing size | Visible-card CORS read capped at 5 MiB; oversize skipped; cached validated preview may be reused | NOT TESTED |
| External model above complete-body budget | No cross-origin large/range fallback | NOT TESTED |
| Late resource after ON; repeat URL and query variants | Dynamic discovery, exact URL identity, no duplicates | NOT TESTED |
| Data URL / same-origin Blob raster and SVG; model-viewer Blob GLB/glTF | Existing bounded policy, exact original where eligible | NOT TESTED |
| Revoked Blob, navigation, tab change, OFF, host denial/revocation | Reject stale work, release resources | NOT TESTED |
| Extensionless observed asset, correct/incorrect MIME, HTML error body | Evidence-based classification; no false verification | NOT TESTED |
| Static/animated equivalents, frame limits, invalid signatures | Correct category; explicit frame PNG, no silent flattening | NOT TESTED |
| 200-asset saturation, 30 advanced observation cap, oversized resources | Bounded discovery and honest limitation | NOT TESTED |
| Original, Current, partial/full ZIP, Export cancellation | Exact original hashes, order, selected set, no stale downloads | NOT TESTED |
| Native permission and save dialogs, both surfaces | Real desktop acceptance, not simulated picker | NOT TESTED |

## Live regression: 3dassets.dev

The maintainer observed 23 GLB/glTF/KTX2/HDR Resource Timing entries while FrilLens did not enable the 3D filter. Record actual observed distinct URL count (bounded history; not a claim of 23 distinct GLBs), same/cross origin, initiator, status and size availability, discovered IDs, selected CORS read result, rendered admitted preview and original hash. Use authorized assets only; no live-site dependency in CI. Reproduce with controlled two-origin fixtures first; allow and deny CORS, include late loads, status withholding, query variants and malformed bodies.

Do not mark a format as supported merely because a suffix is recognized. Extended formats require only the documented detection/consent policy, not new codec implementation. Close #5 only with actual evidence or explicit documented maintainer acceptance of known unsupported cases; keep unresolved mandatory gates open.

## Model-referenced raster textures

Verify PNG/JPEG/WebP material references, including shared ORM channels and a texture reused by several materials. Only observed exact external URLs may join existing asset IDs; never fetch dependencies on discovery. Embedded raster entries use parent/image identity, the existing 200-asset cap and on-demand local extraction from the accounted model cache. Reopen the source model if its cache has been evicted. Verify normal images remain Images, dual membership does not duplicate All/ZIP, original byte hashes, channel Inspect, Safe filtering, cache eviction and document navigation on both Quick surfaces. Expected material color space is not measured file color space. Larger metadata-only models, other embedded formats and runtime-only texture usage are not covered by this path. NOT TESTED.

## Material Preview (sphere)

From a decoded, bounded static PNG/JPEG/WebP or supported 2D KTX2 texture, open Material Preview inside Inspect. Confirm Base Color, Normal, Metallic / Roughness, Occlusion, ORM (R/G/B) and Emissive modes with synthetic textures. Expected use selects the initial mode; an unclassified image defaults to Base Color. Verify orbit/zoom, toggle back to the unchanged 2D channels and PNG snapshot, context loss, repeated opening/closing, and asset changes on Popup and Side Panel. The sphere uses a fixed local environment and a single map, not the source model's full PBR material. No extra requests, autoplay, persistent cache or additional export format. HDR, animations and textures beyond the existing 2 MP decoded Inspector cap are excluded. NOT TESTED.
