# Processing lifecycle audit — 2026-12-09

Baseline: `ade0b770d93003d5ddedb590d877d1f64e321697462f5016181698177761e1ad` (main, after PR #185).
Scope: static review of the Quick Mode discovery/verification/preview pipeline, operation scope, resource budget, worker client, raster and GLB streaming, font inspection, thumbnail queues and native download monitoring. This is a targeted pipeline audit, not a full security certification or exhaustive review of all extension modules. No actual browser reproduction or measured performance benchmark was available at review time.

## Findings addressed in this PR

### P0 — Resource reservation ownership
- `lib/runtime/budget.ts`: a release callback identified a reservation only by its string key. After clear/reacquisition, or replacement of a GPU estimate, an old callback could remove the newer reservation and undercount memory.
- Use per-reservation identity for reads and GPU estimates. Reject non-finite byte counts before accounting. Preserve existing aggregate and concurrency limits.
- Regression: clear/reuse, GPU replacement, NaN accounting.

### P0 — Full-response validation
- `lib/assets/large-raster.ts`: the stream path accepted any successful HTTP response, including 206, and used Content-Length even for encoded responses. A partial or encoded response is not evidence of complete original bytes.
- Admit only HTTP 200 without Content-Range, use an expected length only for identity encoding, and abort the fetch on completion/failure, including Worker admission rejection. No trust criteria relaxed.
- Regression: partial response rejected; fetch cancelled on Worker rejection.

### P1 — Verification completion and stale state
- `lib/assets/large-raster.ts`: unavailable/incomplete stream outcomes and thrown fetch errors could leave attempted assets Pending with no future automatic attempt.
- Publish a non-verified source-unavailable diagnostic for those outcomes.
- `lib/assets/popup.ts`: publish the budget-exceeded diagnostic for an initial reservation failure. Recheck current asset after an awaited raster read. Reject stream updates that would replace a newer validated, unsafe, loading or container-validated result.
- Regression: known-large network failure and incomplete Worker result. Further concurrency/browser coverage recommended.

### P1 — Async cancellation and download polling
- `lib/runtime/session.ts`: already-aborted timeout wrapper could leave a started promise rejection unobserved. Consume late rejection.
- `lib/assets/native-download.ts`: periodic status polling could overlap indefinitely while Chrome's search API was stalled. Allow one in-flight poll; preserve event handling, download IDs and cancellation.
- Regression: pre-aborted promise and stalled download search.

## Remaining risks and recommendations

### P1 — Central scheduling is not yet universal
- `verification-scheduler.ts`, `popup.ts`, `asset-thumbnail.tsx`: scheduler has two ordinary raster/vector slots and one font slot. Models/HDR/KTX2 and some local/inline assets still use separate demand-driven paths. Shared read limits exist, but a slow stream or model may delay other jobs; a permanent automatic-attempt set also prevents recovery after transient failures. Do not blindly auto-fetch every large model.
- Next: one explicit job lifecycle (queued/running/succeeded/retryable/terminal/cancelled), bounded retry with backoff for transient failures, priority for user-triggered work, and separate bounded heavy-stream admission. Keep source scope and byte budgets.

### P1 — Native preview deadlines and cancellation
- `asset-thumbnail.tsx` calls Image.decode and canvas.toBlob without a local deadline. `model-thumbnail.ts` also awaits canvas encoding. `thumbnail-queue.ts` deliberately waits for cancelled native decoders to settle. FontFace uses a timeout and single outstanding native rasterizer guard, but an indefinitely stuck native load may still prevent subsequent font thumbnails.
- Next: browser-level regression fixtures for a stalled decoder, an unresponsive encoder, and recovery after navigation. Adopt cancellable worker/OffscreenCanvas rendering where supported, with a bounded fallback. Avoid simply releasing a slot while unabortable native decodes keep accumulating.

### P1 — Worker throughput and memory
- `workers/client.ts`: three lazy lanes (interactive, bulk, fonts), each serial and bounded. Font inspection already caches validated details by exact Blob identity (`font.ts`), so avoid an unnecessary second parser/cache layer. The bulk lane shares model/raster streaming and archive work; head-of-line blocking is possible. Each WASM instance adds its own heap; payload accounting is not whole-process memory.
- Next: collect queue wait, execution time, source-read time, worker resets, and peak bytes separately. Benchmark before adding more worker instances; consider separate export/stream scheduling or adaptive admission using measured memory, not unbounded workers.

### P2 — UI work and cache lifecycle
- `popup.ts` recomputes semantic/relationship classification when publishing asset changes; repeated per-asset publications can drive CPU/rendering overhead on large pages.
- `thumbnail-queue.ts` intentionally remembers attempts after LRU eviction; scrolling back may show an empty thumbnail until source revision changes. Determine desired UX before adding bounded regeneration. Never retry deterministic invalid content automatically.
- Next: batch noncritical metadata publications, preserve immediate error/terminal events, profile React renders and cache churn.

### P2 — GLB fallback quality and contention
- `glb-stream.ts`, `glb-staging.ts`, `glb-sampled-preview.ts`, `model-thumbnail.ts`: large model paths already bound stream and sampling budgets; sampled geometry is not topology-preserving decimation. The injected stream bridge supports one active job per document, so simultaneous detail/thumbnail requests can contend.
- Next: deduplicate source staging by document/source/revision; benchmark real Khronos ABeautifulGame and compressed/skinned fixtures; check cancellation, OPFS cleanup, renderer context loss and original byte integrity.

### P2 — Real-world coverage limits
- `quick-observer.ts` has explicit discovery bounds and inaccessible frame coverage; detected count, attempted count and verified count are not interchangeable. The prior 68-asset test uses mocked browser responses and fake timers.
- Next: test the user's real page with 68+ mixed assets, slow/blocked fonts, delayed discovery, cache eviction, navigation, manual download during automatic verification, and popup/side panel separately. DevTools and unrelated export/editor modules need their own review.

## Verification checklist

- Run Biome, TypeScript, architecture, Rust fmt/clippy/tests, WASM build, unit tests, extension build and manifest checks.
- Retain all existing security and regression assertions.
- Validate actual Chrome behavior: no permanent Pending after an attempted operation; independent progress under a slow font; memory reservations return to zero; no old-generation publications; no duplicate overlapping status polls.
- Record wall-clock throughput and p50/p95 queue wait, parser/preview latency, peak JS/WASM heap and long main-thread tasks on representative fixtures. Fake timer results are not performance benchmarks.

No new permissions, dependencies or raised memory limits. The PR is not a claim that every runtime defect is resolved.
