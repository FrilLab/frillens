# Architecture

FrilLens is a WXT Manifest V3 DevTools extension. React is the UI adapter; domain logic remains independent of React.

```text
entrypoints/
  devtools/            DevTools panel registration
  panel/               React bootstrap and semantic design tokens
components/
  panel.tsx            Panel composition
  assets/
    asset-explorer.tsx  Search/filter, selection, preview and download
  ui/                  Shared shadcn/ui primitives
lib/
  assets/
    classify.ts        MIME classification
    resource.ts        Bounded metadata projection
    content.ts         Body decoding and validation
    dom.ts             Fixed DOM scan and untrusted result parsing
    devtools.ts        Tab-scoped inspection session
types/
  asset.ts             Asset contract
tests/                 Synthetic tests
public/_locales/       Chrome en/ko/ja catalogs
docs/                  Roadmap and architecture
```

## Dependency direction

Browser entrypoints → UI → inspection adapter and domain modules → types. The DevTools adapter owns the session, the bounded URL deduplication set and opaque response readers, bounded unmatched DOM references and validated static inline SVG. UI receives projected metadata and selected SVG source. Network body access occurs only on selection via DevTools getContent, without replaying HTTP requests. Inline SVG is collected using a fixed top-document expression and validated before retention. DOM URLs merge into network entries by normalized URL, or appear as extension-inferred metadata without a body. The preview uses local object URLs, revoked on selection changes and stop.

Inspection is explicitly started, bounded to current-document requests (by document time origin), 200 displayed assets, 200 extra unmatched references and ten minutes; navigation clears and stops it. Older network entries are excluded even if the Network log is preserved. Metadata from requests missing reliable time information is excluded.

## Asset handling

A MIME allowlist is metadata, not validation or authorization. Bodies are limited to known sizes and validated by encoding, actual byte length and file signature. SVG is limited to static elements/attributes, no scripts, DTD, external references or CSS. Only image elements display local object URLs. Captured code is never inserted as markup. Successful image decoding is required for download. Inaccessible bodies and unsupported formats remain metadata only.

Future feature directories (lib/elements, lib/motion, lib/shaders, lib/gpu, lib/exporters and corresponding UI) are added only when implementing their functionality.

## Design

Follow [FrilLab DESIGN.md](https://github.com/FrilLab/.github/blob/main/DESIGN.md). Reuse FrilSub's shadcn/ui conventions and neutral semantic light/dark tokens; adapt dimensions to DevTools. Use a responsive resource grid, single contextual preview and no decorative containers or duplicate actions.

See [roadmap](ROADMAP.md) and [security policy](../SECURITY.md).

## DOM discovery

Start performs a bounded snapshot after the network log is inspected. Scan DOM repeats it on demand for dynamic changes. The bundled expression reads img currentSrc/src, video poster and computed background-image including pseudo-elements, plus serialized top-level inline SVG. It scans up to 3,000 elements and returns up to 200 URL references and 60 inline candidates. Untrusted result fields are checked again in the extension. Only validated static SVG is retained (64 KiB each and 1 MiB per session). No external resource requests or source execution. Shadow DOM, iframe DOM, and advanced CSS URL syntax are not yet covered.

## Next inspector modules

- `lib/assets/local.ts`, `blob-reader.ts`, `popup.ts`: data validation, selected observed same-origin Blob reading, and Quick Mode popup `activeTab`/`scripting` adapter.
- `lib/assets/zip.ts`, `export.ts`: flat stored ZIP, limits and safe export names; batch UI separate from single preview.
- `lib/assets/model.ts`, `texture.ts`, `types/model.ts`: GLB/glTF metadata (buffers, bufferViews, accessors, extensions, texture refs) and KTX2/HDR texture header metadata, no renderer.
- `lib/elements/inspect.ts`, `components/elements/`: explicit native Elements selection, visual CSS, custom properties, inherited styles, and read-only HTML/CSS reconstruction.
- `lib/motion/inspect.ts`, `components/motion/`: read-only CSS animation/transition and Web Animations API inspection with SVG timeline and cubic-bezier previews.
- `lib/shaders/`, `components/shaders/`: GLSL/WGSL MIME/path-hinted network & `<script>` shader inspection plus explicit, reversible runtime hook.
- `lib/gpu/`, `components/gpu/`: read-only canvas & API detection, rAF cadence timing, and explicit reversible draw/resource counter capture.
- `scripts/asset-fixture.mjs`: synthetic loopback fixture. See `docs/ASSET_TESTING.md`.

DevTools views clean up on navigation/stop/unmount and never call DevTools-only APIs from Popup. Permissions are strictly `activeTab` and `scripting` with zero host permissions or dependencies.

Quick Mode visual results use bounded lazy thumbnail jobs and update asset metadata after validated reads. External preview requests are initiated by the ON switch, scoped to the current scan and subject to normal CORS. The DevTools adapter still reads recorded response bodies without replaying requests.

## Inline SVG resolution

`lib/assets/svg-resolver.ts` is shared by both inspection adapters. It accepts bounded static SVG snapshots and allowlisted root color/fill/stroke and bounds hints, resolves local and unambiguous same-document fragment references using collected SVG roots, and splits definition-only sprites into standalone SVG variants. It preserves the original captured markup separately from the validated reconstructed SVG used for copying and export. A 24×24 viewport is an icon fallback when dimensions, viewBox and suitable measured bounds are missing, not a recovered source value. SVG thumbnails use vector blobs rather than rasterizing tiny icons. Resolution rejects missing/ambiguous references, cycles and excessive expansion. External sprite URLs, arbitrary stylesheet rules, descendant computed style reconstruction and network-only sprite splitting are outside this slice. No additional permissions or dependencies.

Inline SVG resolution now includes bounded descendant computed presentation values (128 nodes per SVG, 512 per scan). Local fragment paint references are normalized; original markup remains separate. Limited running linear numeric Web Animations keyframes are translated to finite declarative SVG animate nodes (500–60000 ms, at most 20 iterations and 12 animations per SVG). This is a reconstruction, not original CSS or exact playback phase. Complex easing, transforms, filters, script-driven motion and inaccessible references remain outside this slice. No new permission or dependency.
