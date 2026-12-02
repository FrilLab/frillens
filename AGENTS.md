# FrilLens development instructions

FrilLens is a frontend rendering resource inspector, not a general-purpose downloader or website copier.

Use WXT, strict TypeScript, React, Tailwind CSS, Chrome i18n, Biome, Vitest and pnpm. Keep the default WXT entrypoint structure. Do not add backend services, databases, external telemetry, i18n libraries or unnecessary runtime dependencies. Keep inspection adapters separate from the UI when implemented; avoid speculative abstractions.

Asset Explorer uses a DevTools panel and Quick Mode popup (`activeTab` and `scripting` on explicit user initiation) to inspect image responses, bounded DOM/CSS image references and validated static inline SVG. No required host permissions, debugger, manifest content scripts or unattended background response capture. Optional HTTP(S) host permissions may be requested for an explicitly selected observed image after a normal CORS read fails. The event-driven service worker stores tab/origin opt-in only in trusted storage.session; an isolated-world observer retains bounded image URL metadata, stops on OFF/pagehide/expiry, and never fetches resources. Future capabilities require explicit user initiation, minimal permissions, inspected-tab scope, bounded local data processing and safe text rendering. Never bypass access controls/DRM, collect credentials, execute captured code, or expose private data in logs or exports.

Keep en/ko/ja message keys aligned. Run lint, typecheck, test, build, verify:manifest and zip. Pin Actions to full commit SHAs, follow the FrilLab Engineering Standard, and do not claim store approval or feature completion without evidence. Do not publish or merge without owner approval.

See [roadmap](docs/ROADMAP.md) and [architecture](docs/ARCHITECTURE.md). Keep entrypoints thin, UI in components, pure feature logic in lib, and data contracts in types. Implement Asset Explorer first; add other feature directories only with actual functionality. Treat MIME classification as metadata, not validation or authorization.

Follow [FrilLab DESIGN.md](https://github.com/FrilLab/.github/blob/main/DESIGN.md) and FrilSub's functional minimalism: shadcn/ui primitives, semantic neutral light/dark colors, accessible contextual controls, responsive DevTools layout, no redundant or decorative UI.

DOM scanning uses a fixed bundled read-only expression and untrusted result validation. Never fetch discovered URLs during discovery or execute page-supplied code. Popup prefers existing DevTools response bodies via a tab/document-scoped local bridge; ordinary credentialless page CORS reads and explicitly approved host reads are limited to observed image URLs. Keep SVG source as text and preserve session limits.

For #5–#9, follow the detailed issue acceptance criteria and docs/ASSET_TESTING.md. Keep browser evidence separate from CI. Local Blob reading is limited to observed same-origin blob references, never remote HTTP. No model rendering or arbitrary code execution; ZIP and CSS outputs must remain bounded.

Quick Mode explicitly separates browser-native URL previews from validated export. Observed DOM image URLs may load in img only after ON; no referrer, no injected SVG markup. The downloads permission is used only for explicit, labeled, unverified original URL download of a current-tab observed HTTP(S) image (never a known invalid/restricted/oversize asset). Chrome manages cookies and redirects; do not supply custom headers, auto-open or claim validation. ZIP and validated exports retain all existing checks.

Side Panel is an expanded presentation of the shared Quick Mode explorer, not a new inspector. The sidePanel permission opens the panel only; it grants no host access. Restrict worker messages to exact own popup/sidepanel pages. Clear per-view results on active-tab changes and sync existing tab/origin intent; do not auto-grant newly selected tabs. DevTools remains separate.
