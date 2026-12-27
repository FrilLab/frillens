# GLB adaptive rendering and streamed geometry checks

> Superseded in v1.1.1 for opened models: one transfer checks all supported geometry and prepares a copy with materials. See [Architecture](ARCHITECTURE.md). The notes below remain valid for automatic card checks.

The 28 MiB ceiling remains a full-source interactive preview budget, not a detail-view visibility gate. Larger observed GLBs can explicitly request compact geometry through the existing document-owned stream and OPFS staging path. The manual path reserves the existing 16 MiB working budget, releases it on detail cancellation, and does not replace original metadata with preview metadata. No original download trust is granted by rendering. A second manual stream may be needed when only a thumbnail is cached.

Thumbnail renderer keeps its small drawing buffer until PNG encoding, checks for nontransparent pixels, and retries a neutral double-sided material and then the existing bounded wireframe fallback when empty. A PNG with no visible pixels is no longer success. This does not guarantee high-quality topology-preserving LOD; sampled geometry may remain sparse.

The staged file is inspected through the existing WASM GLB layout parser plus a bounded Rust POSITION/index scan (1 MiB chunks, 64 MiB aggregate read budget, 4096 reads). Checks finite float VEC3 positions and unsigned scalar indices against primitive vertex count. Sparse, quantized, compressed, implicit or external geometry remains partial. Invalid supported values block preview and existing unsafe original-download policy applies. Other attributes, topology, decoded textures and extension semantics are not completely validated. The overall structural label is not promoted to payload-verified.

Restore original #170 labels (en GIFs/Frames, ko GIF/프레임, ja GIF/フレーム). No change to filter classification or format support.

QA: real ABeautifulGame.glb on Chrome; check nonempty thumbnail pixels, detail viewer button and reduced notice, original byte identity, cancellation, memory and repeated selection. Mocked session and Rust tests do not establish real-site rendering success.
