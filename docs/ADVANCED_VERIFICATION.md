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

Limitations: large HDR/KTX2 and glTF outside complete-read limits retain
existing explicit inspection/download behavior. A subsequent GLB preview may
need another acquisition because staging is temporary, not a persistent
source cache. Full model payload coverage, compressed texture payload
validation, embedded texture verification and actual browser performance
regressions remain release follow-up work. Do not mark release GO from
this change alone.
