# FrilLens development instructions

FrilLens is a frontend rendering resource inspector, not a general-purpose downloader or website copier.

Use WXT, strict TypeScript, React, Tailwind CSS, Chrome i18n, Biome, Vitest and pnpm. Keep the default WXT entrypoint structure. Do not add backend services, databases, external telemetry, i18n libraries or unnecessary runtime dependencies. Keep inspection adapters separate from the UI when implemented; avoid speculative abstractions.

The initial scaffold is a DevTools panel only. No host permissions, debugger, content scripts or capture by default. Future capabilities require explicit user initiation, minimal permissions, inspected-tab scope, bounded local data processing and safe text rendering. Never bypass access controls/DRM, collect credentials, execute captured code, or expose private data in logs or exports.

Keep en/ko/ja message keys aligned. Run lint, typecheck, test, build, verify:manifest and zip. Pin Actions to full commit SHAs, follow the FrilLab Engineering Standard, and do not claim store approval or feature completion without evidence. Do not publish or merge without owner approval.

See [roadmap](docs/ROADMAP.md) and [architecture](docs/ARCHITECTURE.md). Keep entrypoints thin, UI in components, pure feature logic in lib, and data contracts in types. Implement Asset Explorer first; add other feature directories only with actual functionality. Treat MIME classification as metadata, not validation or authorization.
