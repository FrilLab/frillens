# Embedded-frame diagnostic scope (issue #163, first step)

This draft introduces a tested, bounded identity and cancellation primitive for future view-owned frame diagnostics. It is deliberately not wired into Chrome or the download pipeline. No permissions, observation range, data collection, injection, media extraction, or store behavior change.

The diagnostic identity includes tab ID, window ID, frame ID, document ID, canonical HTTP(S) origin, and observation generation. The registry is memory-only, bound to one view, and limited to eight frame identities. Replacing a document or observation generation cancels prior work; disposing a view aborts all tracked work. A registry is not proof that a browser granted access or that the user authorized use of a resource. Its caller must provide independently verified identity; untrusted page data is not proof.

## Remaining implementation gates

- Define a browser adapter and consent design using owned synthetic fixtures; verify native Chrome behavior before expanding inspection.
- Bind each view to the parent document identity and dispose on parent navigation, OFF, tab changes, or permission loss.
- Verify child identity changes and removal with native Browser QA.
- Only expose metadata-only diagnostic states for unresolved or protected media. Do not add media extraction from peer traffic, denied responses, protected content or unauthorized sources.
- Keep diagnostics free of full resource URLs, credentials and signed query strings.
- Review any changes to permissions, privacy disclosures and the Chrome Web Store listing separately.

The production Quick and Full profiles remain unchanged. This draft does not resolve #163 or establish cross-origin video support.
