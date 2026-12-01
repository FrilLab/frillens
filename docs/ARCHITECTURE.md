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
    devtools.ts        Tab-scoped inspection session
types/
  asset.ts             Asset contract
tests/                 Synthetic tests
public/_locales/       Chrome en/ko/ja catalogs
docs/                  Roadmap and architecture
```

## Dependency direction

Browser entrypoints → UI → inspection adapter and domain modules → types. The DevTools adapter owns the session, the bounded URL deduplication set and opaque response readers. UI receives only projected metadata. Body access occurs only on selection via DevTools getContent, without replaying HTTP requests. The preview uses local object URLs, revoked on selection changes and stop.

Inspection is explicitly started, bounded to current-document requests (by document time origin), 200 unique URLs and ten minutes; navigation clears and stops it. Older network entries are excluded even if the Network log is preserved. Metadata from requests missing reliable time information is excluded.

## Asset handling

A MIME allowlist is metadata, not validation or authorization. Bodies are limited to known sizes and validated by encoding, actual byte length and file signature. SVG is limited to static elements/attributes, no scripts, DTD, external references or CSS. Only image elements display local object URLs. Captured code is never inserted as markup. Successful image decoding is required for download. Inaccessible bodies and unsupported formats remain metadata only.

Future feature directories (lib/elements, lib/motion, lib/shaders, lib/gpu, lib/exporters and corresponding UI) are added only when implementing their functionality.

## Design

Follow [FrilLab DESIGN.md](https://github.com/FrilLab/.github/blob/main/DESIGN.md). Reuse FrilSub's shadcn/ui conventions and neutral semantic light/dark tokens; adapt dimensions to DevTools. Use a responsive resource grid, single contextual preview and no decorative containers or duplicate actions.

See [roadmap](ROADMAP.md) and [security policy](../SECURITY.md).
