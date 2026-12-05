# Read-only path metadata resolution

`GET /api/v1/sync/roots/:rootId/capabilities` advertises `batchResolve` only when
the repository supports scoped path metadata. Neptune can then use
`POST /api/v1/sync/roots/:rootId/metadata/resolve` with `{ "paths": [...] }`.
Paths are decoded names relative to that device's assigned root. They are not
DAV aliases or caller-selected resource roots.

Requests contain 1–500 paths. Existing 4 MiB identity-body/response ceilings,
four concurrent metadata readers, device credentials, read rights, revocation,
active-root and parent-root checks apply. Paths have at most 128 segments,
255 characters per segment and 32768 characters total. Absolute/traversal,
encoded-separator, backslash and control-character paths are rejected.

The PostgreSQL resolver reads every requested path under one MVCC statement,
using scoped parent/name indexes. Results preserve request order and duplicates.
Unavailable/out-of-scope resources are `not_found` observations, not ABSENT or
mutation preconditions. The endpoint never changes writer enrollment, storage,
revisions, CAS or upload receipt semantics. It is not an upload endpoint.

Unit tests cover the validator, scoped authorization and capability contract.
Explicit integration tests cover a 100k PostgreSQL catalog over Nest HTTP,
checkpoint dump/restore, indexed query plans, live revocation and peer roots.
A separate Windows composition verifies a physical 100k tree through actual
HTTPS and the production Neptune reader, including wrong trust and credentials.
These opt-in fixtures require owned PostgreSQL identity proof and isolated
directories; ordinary CI skips do not count as their acceptance.

For the release, source-bound qualification of these changed runtime inputs is
required. The 0.2.17 retained qualification remains historical evidence and does
not automatically qualify the new resolver. Release assets, signatures, OCI
digests and the companion Neptune version are checked separately.
