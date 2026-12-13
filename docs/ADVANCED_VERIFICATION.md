# Independent advanced asset verification

Release follow-up to #200–#202 and #204. The existing document-owned heavy
verification lane admits known-size and unknown-size observed GLB/glTF,
HDR and KTX2 candidates using existing complete-buffer limits. Large observed
GLBs use existing bounded range/OPFS inspection without creating a WebGL
context. An acquisition-size failure for an unknown GLB can also select
that path. Existing document authorization, cancellation, stream locks, read
admission and storage caps remain authoritative.

Buffered GLBs additionally check embedded primitive positions and indices
with the same bounded WASM scan used by staged GLBs. This does not establish
full validation of every accessor, compressed primitive, embedded texture
or external dependency. Structural models remain unverified. No verified
label is added for a successful render or a metadata-only result.

Safe material groups are built from all discovered maps before filtering;
groups with any unverified discovered map or preview asset remain hidden.
This is not a guarantee that an undiscovered dependency is safe or present.

The automatic GLB stream can prepare bounded CPU-side geometry during the
same staged inspection. The existing session LRU accounts for the temporary
derived geometry until thumbnail rendering or eviction. It is never an
original export source, and no WebGL context is created during inspection.
Evicted geometry may require a later acquisition. The existing non-Range
request ceiling and rendering context assertions remain unchanged.

Cached-parent embedded textures are admitted on the same independent heavy
lane. Embedded KTX2 receives the texture worker's explicit coverage rather
than generic confirmed-format trust. Parent replacement, cache eviction and
document changes retain the existing source identity checks.

Limitations: large HDR/KTX2 and glTF outside complete-read limits retain
existing explicit inspection/download behavior. Embedded images of streamed
models without a retained original remain unavailable for this lane. Full
model payload coverage, compressed texture payload validation and fresh
browser performance regressions remain release follow-up work. Do not mark
release GO from this change alone.

KTX2 coverage now distinguishes a container-range check from supported full
payload checks. Uncompressed 2D RGBA8 uses exact mip byte counts and disjoint
ranges. Supported Basis ETC1S/UASTC validates every mip with the packaged
CPU decoder, within the existing 2 million decoded-pixel inspection ceiling.
Unsupported layouts or decoder failures remain unverified, not automatically
unsafe. Prefix reads cannot claim payload validation. Model-wide compressed
geometry and external dependencies remain outside this proof.
