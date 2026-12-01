# Security policy

FrilLens is an unpublished development version. Report issues against the latest main commit; no production version is supported yet.

Use [private vulnerability reporting](https://github.com/FrilLab/frillens/security/advisories/new) when enabled. Otherwise open a public issue requesting a private contact route without disclosing exploit details. Include the affected revision, browser version, impact and synthetic reproduction. Never share credentials, private page data or signed URLs. Coordinate disclosure before publishing details.

## Security boundary

- No broad host access, debugger permission, content scripts or persistent background collection in Asset Explorer.
- Inspection must be explicitly initiated, scoped to the inspected tab, bounded in size and duration, and stopped on navigation or close as applicable.
- Treat inspected page data as untrusted. Render source as text; do not execute captured code or remote code in extension contexts.
- Do not collect cookies, authorization headers, passwords, session tokens, private request bodies or unrelated browsing history.
- No access-control or DRM bypass; no remote transmission by default. Review each permission change and export path.
- Use synthetic or appropriately licensed fixtures. Follow [FrilLab Engineering Standard](https://github.com/FrilLab/Engineering-Standard).

See [PRIVACY.md](PRIVACY.md).

## Asset Explorer controls

- Network bodies are accepted only for supported image MIME types from successful HTTP(S) GET requests, excluding partial responses and URLs containing embedded credentials. DOM URL-only candidates are metadata inferred from known image extensions, never fetched.
- Current-document time boundary, 200 resource maximum, 10-minute session, clear on stop/navigation, no network replay.
- Read network response bodies only after selection; known size up to 5 MiB, post-read size and format-signature checks. Size limits are not proof of safe decoded dimensions.
- Render previews with an image element and local object URL; never use captured HTML/SVG as extension markup. SVG preview/export accepts only a narrow static element/attribute subset, no DTD, scripts, external references or CSS; unsupported SVG remains metadata only.
- Download only explicitly selected, validated and successfully decoded images. No URL query/fragment in file names. No authentication or DRM bypass.

## DOM discovery controls

- Fixed bundled read-only DevTools expression, no interpolation of page data or user code, no page event hooks, no persistent injection. The page context can be hostile; validate every returned field and bound result sizes before use.
- Top document only, maximum 3,000 scanned elements, 200 URL candidates and 60 inline SVG candidates per scan. Only validated static SVG is retained, with a 64 KiB per-item and 1 MiB session limit. SVG source is displayed as text, not HTML.
- No form values, cookies, credentials or whole-document HTML capture. No DOM/CSS URL replay, no remote loading of previews. DOM URL references without an available recorded response are metadata only. No new host or debugger permissions.
