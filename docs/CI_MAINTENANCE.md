# CI and dependency maintenance

> **Transition reference:** The current development tree still contains Video/Audio and Full/DevTools implementations. This document describes that existing behavior, not the target public product. Advanced feature development is frozen in this repository; see [AGENTS.md](../AGENTS.md) and [ROADMAP.md](ROADMAP.md). Keep applicable safety requirements and existing checks until a reviewed separation PR removes the corresponding code. Existing checks remain required until equivalent asset-only verification lands; do not skip or relax failing tests to accelerate the split.

Keep required checks and SHA-pinned Actions. Version update PRs are grouped per ecosystem; security updates remain enabled through repository settings and are not delayed by this weekly schedule. Breaking version updates stay separately reviewable (Cargo patch-only grouping). The open PR limits apply to version updates, not security updates.

## Repository settings (maintainer action)

1. Merge the workflow changes before enabling merge queue. Confirm the existing CI, dependency review, lockfile audit and secret scan job names remain the required checks.
2. In Settings → General → Pull Requests, enable Allow auto-merge and Automatically delete head branches if desired.
3. For an eligible organization repository, enable Require merge queue on the exact main branch rule/ruleset. Start with build concurrency 1, minimum/maximum merge group size 1, squash, and a check response timeout sufficient for the existing CI (e.g. 30 minutes). Preserve required review and security rules. Check that every required workflow supports merge_group; organization-level rules may need administrator attention. CodeQL is currently a main/scheduled workflow, not a new merge-queue check.
4. For the first queue entry, verify all required checks are reported on the merge-group commit. Do not bypass a missing check. If the queue is unavailable, use auto-merge with existing required checks and update/rebase as needed.
5. In Settings → Advanced Security or Code security, keep Dependabot alerts and security updates enabled.

Existing Dependabot PRs do not automatically become a group immediately. After the maintenance PR is merged, let Dependabot update or rebase existing PRs and review their current checks. Do not close unresolved security fixes merely to reduce PR count.

## Browser test reliability

The Full E2E harness must select the native DevTools panel attached to the actual fixture document, not the first frontend. Startup failures record observed targets, tabs and errors. The assertion remains mandatory in Browser QA; there is no skip or success-on-retry fallback. Inspect the diagnostic artifact before attributing a failure to dependencies.

## CI caching

The Cargo cache and Chromium cache are repository-scoped optimizations; exact lockfiles and the pinned toolchain still drive builds. Cached tools are checked for the expected version. Keep untrusted PR caches isolated from protected branch runs and never use pull_request_target to execute untrusted code. The wasm-bindgen crate pin in Cargo.toml determines the CLI version. WXT zip builds each profile’s unpacked extension and archive in one invocation. Verification compares the entire ZIP to the unpacked build using its inventory, executable provenance and file hashes.

## Profile compatibility cost

A warm local Node 22 run on macOS arm64 took 1.32 s for Quick packaging and 1.22 s for Full packaging, including the WASM prerequisite. On GitHub’s Ubuntu runner, the Full compatibility step took 3 s (2.304 s for packaging) within the 61 s required job. CI times the step after the shared toolchain setup. [Profile separation CI run](https://github.com/FrilLab/frillens/actions/runs/47285190571)

## Remaining verification

Check the first actual merge_group run before requiring the queue. Browser and cache improvements must be validated on GitHub Actions; a configuration change alone does not prove flaky failures are resolved.

## Fast merge policy

The required `verify` job runs on pull_request and merge_group (if the queue is enabled), plus manual dispatch. It retains lint, typecheck, native Rust format/Clippy/tests, Vitest, WASM/ZIP build, manifest and packaged runtime checks. The same job additionally packages and verifies Full after Quick using the warmed Cargo and wasm-bindgen setup. It retains the Quick unpacked artifact and never requires Chromium or FFmpeg. Dependency review, lockfile audit and secret scan remain required and unchanged.

For a solo maintainer prioritizing development latency, the optional merge queue may be disabled in the repository's main ruleset. To avoid mandatory rechecks for unrelated main changes, disable only the strict up-to-date option if the maintainer accepts the risk that independently passing PRs can interact after merging. Keep required status checks, pull requests, conversation resolution, force-push/deletion protection and all existing security checks. Review actual conflicts and risky combined changes manually. Merge queue support remains available if needed; enabling it necessarily runs checks on the merge-group commit again. The fast workflow no longer duplicates its work on main push; protected merges require PR checks. Existing scheduled and main-push security workflows remain unchanged.

Browser QA runs the Quick processing and E2E suites and the separate Full E2E suite. It runs nightly (03:27 Asia/Seoul) and on manual dispatch, not on routine PR, merge group or push. Run it on the exact candidate ref before merging changes to binary parsers, security/authorization, download/streaming, decoders, rendering or extension lifecycle when practical, and require a passing result for the exact release commit before any publication. Nightly failures must be triaged; do not treat a fast check as evidence of browser compatibility. Native OS picker and permission acceptance remain manual release gates. No test assertions are removed. Install and test steps have explicit timeouts.
