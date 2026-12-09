# Processing performance — first integration pass

Baseline: main after PR #186. No dependency, permission or existing memory-budget changes.

## Local development diagnostics

Open the extension popup or side panel's own DevTools console in a development build:
```js
window.__frillensProcessingMetrics()
```
Aggregates (count, totalMs, maxMs, errors, cancelled) by queue, Worker operation, automatic verification lane, acquisition category, native preview and UI publication. Divide totalMs by count for mean latency. Worker duration includes message transfer and parser startup, not just WASM execution. Scheduler completion counts do not imply verified trust. No file names, URLs, content, persistent storage or external telemetry; at most 64 aggregate keys. Disabled in production.

## Scheduling and native boundaries

Two ordinary raster/vector slots, one font slot and one heavy slot. The heavy slot admits known large rasters and observed advanced assets with known size at most 5 MiB, using existing bounded acquisition and shared validation. Large/unknown models and textures retain demand-driven paths. Direct user/visible-card requests remain subject to existing shared caches/budgets and can run outside automatic slot limits. Only a pre-read document-proof timeout is retried once after 500 ms; no retry on invalid content. This is not yet a universal priority queue.

Image decode: 8 s; canvas encoding: 5 s; thumbnail model loading: 20 s. A timed-out native operation retains its capacity until settled; no unbounded abandoned decoder jobs. A late model result is disposed. Font native guard remains as before. Stalled native operations may temporarily prevent subsequent work of the same type; other lanes can proceed. No change to full-detail renderer.

Semantic classification skips re-grouping when the existing semantic input keys are unchanged (status-only updates). Status publication remains immediate; no delayed trust state. Measure real React rendering separately before more aggressive batching.

## QA

Run existing CI and new regression tests. On real Chrome compare 68+ mixed assets with delayed fonts, large raster, GLB/HDR/KTX2, slow native decode, manual download during verification, navigation and cache eviction. Collect wall-clock time, queue wait, Worker time, native preview time and heap separately; no actual throughput claim from fake-timer tests. Consider priority/retry policy, archive lane isolation, and OffscreenCanvas only after measured evidence.
