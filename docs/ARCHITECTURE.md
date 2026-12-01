# Architecture

FrilLens is a WXT Manifest V3 DevTools extension. React is the UI adapter; domain logic is independent of React and browser APIs.

```text
entrypoints/
  devtools/           DevTools panel registration
  panel/              React bootstrap and styles
components/
  panel.tsx           Panel composition
  assets/
    asset-explorer.tsx  Initial Asset Explorer shell
lib/
  assets/
    classify.ts       Pure MIME classification
types/
  asset.ts            Asset format/category contract
tests/
  assets.test.ts      Synthetic classification tests
  locales.test.ts     Localization parity
public/_locales/      Chrome en/ko/ja message catalogs
docs/                 Roadmap and architecture
```

The initial asset classifier does not inspect a page or fetch data. The current shell explicitly indicates that inspection is not implemented.

Future feature directories (lib/elements, lib/motion, lib/shaders, lib/gpu, lib/exporters and corresponding UI) are added only when implementing their functionality. No empty placeholders or speculative shared engine.

## Dependency direction

Browser entrypoints → UI components → feature domain modules → shared data contracts. Browser-specific collection adapters will be separated from pure classification and UI. Keep browser permissions and data acquisition out of shared types and domain logic. Future adapters may deliver bounded, sanitized metadata to the active inspection session. Never retain authentication headers, signed URLs in logs, or unrelated page data.

## Asset handling

Classification uses a narrow MIME allowlist, not a guess based on a URL. Unrecognized MIME types return null. Classification is not content validation, access authorization or proof of safety. A future preview/export adapter must validate actual content, use safe isolated rendering, and never inject captured SVG/HTML or execute scripts in the extension. No permission changes or capture capabilities are included in this foundation.

See [roadmap](ROADMAP.md) and [security policy](../SECURITY.md).
