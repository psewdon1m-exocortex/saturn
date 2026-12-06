# Neptune → Hyperion: stage 1 compatibility

Saturn 0.2.20 retains the enrolled root, device, policy, clock, physical paths and
all private authority checks. This is not a new pipeline/device kind and does not
enable a root or turn the requested product name into authority.

Guarded sync routes accept exactly `neptune-sync/1` and `hyperion-sync/1` in the
outer binding. Every other binding field still compares exactly. Original
requests, including exact-byte small-batch manifests and embedded operation
intents, are never rewritten. Their hashes and historical replay semantics are
unchanged. The runtime continues to construct its internal legacy binding.

`X-Exocortex-Sync-Protocol: hyperion-sync/1` explicitly requests the new public
representation. Without that header, or with `neptune-sync/1`, serialized JSON
is returned unchanged. An unknown header is a 400, not an authentication fallback.
The adapter projects only a recognized seven-field top-level binding and/or the
top-level `binding` object of an explicitly known capabilities schema. Unknown
envelopes and historical outcomes keep their original bytes. It does not recursively
rewrite receipts, strings, names, binary streams or opaque signed cursors.
Projection precedes gzip, preserves both Vary dimensions, is no-store and
rechecks the uncompressed 4 MiB limit after the longer label is applied.

The same scoped credential is required on every accepted call. Revocation and
root/epoch/incarnation mismatches remain enforced. No database migration,
registration reset, token regeneration or production Register mutation is needed.

Deploy compatible Kernel/Saturn before switching discovery to the future Hyperion
release repository. Keep both `repositories.neptune.url` and
`repositories.hyperion.url` during the transition, pointing at the owner-approved
canonical repository. Historical releases, signatures and reports retain their
original Neptune names. Stage 2 is separately qualified against its actual bytes.
