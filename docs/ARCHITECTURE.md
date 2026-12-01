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

- `lib/assets/local.ts`, `blob-reader.ts`: data validation and selected observed same-origin Blob reading. The page-local job has bounded streaming, polling and cleanup; returned data is untrusted.
- `lib/assets/zip.ts`, `export.ts`: flat stored ZIP, limits and safe export names; batch UI separate from single preview.
- `lib/assets/model.ts`, `types/model.ts`: GLB/glTF metadata and recorded texture-reference matching, no renderer.
- `lib/elements/inspect.ts`, `components/elements/`: explicit native Elements selection, visual CSS projection and read-only reconstruction.
- `scripts/asset-fixture.mjs`: synthetic loopback fixture. See `docs/ASSET_TESTING.md`.

Asset and element views are mutually exclusive. Leaving a view clears its inspection data. No new browser permissions or dependencies.
