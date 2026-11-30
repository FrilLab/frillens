# Security policy

FrilLens is an unpublished development scaffold. Report issues against the latest main commit; no production version is supported yet.

Use [private vulnerability reporting](https://github.com/FrilLab/frillens/security/advisories/new) when enabled. Otherwise open a public issue requesting a private contact route without disclosing exploit details. Include the affected revision, browser version, impact and synthetic reproduction. Never share credentials, private page data or signed URLs. Coordinate disclosure before publishing details.

## Security boundary

- No broad host access, debugger permission, content scripts or persistent background collection in the initial scaffold.
- Future inspection must be explicitly initiated, scoped to the inspected tab, bounded in size and duration, and stopped on navigation or close as applicable.
- Treat inspected page data as untrusted. Render source as text; do not execute captured code or remote code in extension contexts.
- Do not collect cookies, authorization headers, passwords, session tokens, private request bodies or unrelated browsing history.
- No access-control or DRM bypass; no remote transmission by default. Review each permission change and export path.
- Use synthetic or appropriately licensed fixtures. Follow [FrilLab Engineering Standard](https://github.com/FrilLab/Engineering-Standard).

See [PRIVACY.md](PRIVACY.md).
