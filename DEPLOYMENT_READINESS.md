# saturn deployment and recovery contract

The Hyperion compatibility boundary projects the response and accepts the two
supported protocol labels. Stored root and device IDs, authority fingerprints,
signed cursor inputs, immutable request bytes and historical outcomes retain
their existing meaning. Legacy clients keep their response representation.
Unknown labels and changed root, epoch or incarnation are refused. The
[release matrix](https://github.com/psewdon1m-exocortex/general/blob/main/RELEASE_MATRIX.md)
records the current service pins.

This service-local record is subordinate to the coordinated
[Part 11 deployment profile](https://github.com/psewdon1m-exocortex/general/blob/main/PART_11_INITIAL_MULTI_SERVICE_DEPLOYMENT.md)
and the shared-agent contracts in
[Part 09](https://github.com/psewdon1m-exocortex/general/blob/main/PART_09_SERVICE_AGENTS_DEPLOYMENT_AND_LIFECYCLE.md) and
[Part 10](https://github.com/psewdon1m-exocortex/general/blob/main/PART_10_SERVICE_AGENTS_UI_AND_OPERATOR_WORKFLOWS.md).

Material for older releases is available in their immutable source tags.
The production storage layout v3 uses the canonical
operator roots `# drop point`, `# laboratory`, `# sync inner services`,
`# mastermind`, `# volt`, `# sync windows`, `# sync outdoor connections` and
`# references`. Stable public aliases such as `/backups/...` remain unchanged.
The Storage new interface adds direct navigation and share details while API,
sync, backup, recovery and database migration tests cover the renamed physical
paths and reversible upgrade boundary.

The 0.2.12 embedded operator guide adds current searchable instructions and an
obligatory browser documentation gate. It retains the 0.2.11 Storage new card
view, original Storage table and all existing access boundaries. Transfer
lifecycle hardening retires dead one-shot WebDAV uploads after a
coordinated restart without deleting resumable, owner, Drop or recoverable
payloads. Conditional retries revalidate the target identity and cannot replace
a newer or trashed resource. Reconciliation scans are single-owner operations,
and one failed maintenance step no longer suppresses independent worker tasks.

Owner login and administration routes use the public/non-indexable authenticated profile and are reachable from every client IP. Access Key verification, sessions, CSRF and reauthentication protect owner data. Public capability, backup enrollment and ingest, WebDAV and Servitor backup check-in routes retain their own authentication. Configure explicit trusted proxies; do not trust arbitrary forwarded IP headers. The server-managed Nginx denies probes before proxy routing and serves `/synchronization` for authorized operators while health stays host-local. Saturn owns no public listener or TLS state: its API and static web process bind only to host loopback. Recovery validates archived public settings and SFTP access before database replacement, restores the active storage profile, and rolls back both configuration and PostgreSQL on failure. Servitor installs matched app/web images, runs migrations and holds the operator-downloaded database snapshot in RAM for rollback; after restart, the original ZIP must be uploaded. See [protocol 2 migration](docs/UPDATE-PROTOCOL.md).

## Trust and operator prerequisites

The deployment profile uses Kernel, Volt, Saturn, Servitor and Gryphon. Servitor includes the host backup worker. Attaching a service reuses healthy host agents at their installed versions. Run `sudo servitor tui` for shared-agent release checks and updates. Use each service’s Settings → Backup to manage its schedule and scoped binding. Jobs retain their identifiers across page reloads and must reach a verified terminal result.

Release manifests use detached RSA-PSS-SHA256 signatures with a per-project RSA key of at least 3072 bits, while Saturn retains its Ed25519 installer signature. Keep both private keys only in GitHub Secrets and expose them only to the protected release-signing job. CI derives the public counterparts and embeds them in Saturn's versioned `bootstrap.sh`; bootstrap creates `/etc/exocortex/release-trust/saturn.pem` and `/etc/vault/release-public-key.pem`, verifies the manifest before downloading the service, and never replaces an existing mismatching key automatically. No `scp`, manual release-key fingerprint or separately downloaded public key is part of this trust path. The release bundle pins the supported signed Servitor artifacts for server-managed Nginx.

Populate actual Kernel/Volt bootstrap coordinates, service tokens, SFTP host fingerprint, canonical HTTPS origins and exact server-Nginx proxy hops. Saturn has its own bootstrap and mode-`0600` `/etc/vault/.env.production`; neither is shared with another service. Its login is public-authenticated and reachable from every client IP: do not introduce `OPERATOR_CIDR`, a VPN prerequisite or an IP allow-list. Access Key validation and bounded application sessions protect all owner data. Saturn runs no embedded Nginx and uses no coturn; a genuine future WebRTC NAT-traversal feature requires a separate reviewed TURN decision. Secrets must not appear in links, responses, browser persistence or logs. Public login pages remain non-indexable; crawler directives are not an authentication boundary. Resolve service data and generated link origins through Kernel; bootstrap trust and local loopback helper endpoints are explicit exceptions.

## Recovery boundaries

Automatic logical replacement is blocked when registered sync roots or sealed
upload identities require backend reconciliation. A database dump alone does
not restore backend bytes, custody or fencing. See the coherent journal recovery
contract in `packages/recovery/COHERENT_JOURNAL_RECOVERY.md`; an ordinary empty
stand restore does not qualify activated-root recovery.

Keep the Access Key and host-recovery passphrase separately from recovery files. Main-service recovery retains user settings and application data while preserving or requiring re-enrollment of external host trust. Use `sudo servitor tui` for host recovery. Servitor host recovery, Servitor Backup, Gryphon, Wyvern and Window use separate setup codes, producer identities and revoke lifecycles when configured. Gateway stores each configured service under its own physical `# sync inner services/<service>/<server>` tree while receipts retain the stable `/backups/<service>/<server>` logical alias; an absent service needs no identity. Saturn exposes neither a helper-recovery browser form nor a proxy route. The files exclude executables, release trust keys, systemd units and head deployment environments. Install trusted software before restoring one downloaded service-scoped file. Each file fails explicitly at 128 MiB expanded or 10000 files; it never silently omits data or replaces neighboring service roots.

## Acceptance evidence

The authenticated `/documentation` operator guide follows the central bounded,
two-scroll-owner contract and documents current file, host/agent, backup,
restore and update behavior. Direct navigation retains owner authentication
and private/no-store/noindex delivery. Its acceptance and coverage limits are
recorded in [Embedded documentation](docs/implementation/EMBEDDED_DOCUMENTATION.md).

The optional owner **Storage new** view has its own
[design and compatibility contract](docs/implementation/STORAGE_NEW.md).
It shares the existing file handlers and access boundary with the original
Storage view; no schema/file migration is required. Web and API must update
together for the eight-item navigation preference. The original `/files` route,
public shared-link variants, backup and restore formats remain available.

`apps/api/src/host-recovery-http.integration.test.ts` runs the actual
Nest/Fastify backup controllers with the production raw-body parsers and local
filesystem storage. It rejects missing/unsupported chunk Content-Type with
HTTP 415 and no accepted bytes, resumes all five host scopes, verifies exact
stored bytes and denies a peer identity. With `UPDATER_HTTP_TEST_SOURCE` set to
the absolute Servitor checkout path, it also runs the Go client's real
enrollment, private credential persistence, capabilities, publication, replay,
download, checksum, decryption and isolated restore through that server.
Run `pnpm --filter @saturn/api exec vitest run src/host-recovery-http.integration.test.ts --reporter=verbose`.
Metadata is in-memory by default. Set `SATURN_HOST_RECOVERY_TEST_DATABASE_URL`
to a disposable local database to exercise the real PostgreSQL repository in
a unique migrated schema, cleaned up after the test. Both modes passed for all
five scopes; production SFTP and remote host lifecycle remain outside this
HTTP regression. The parser accepts the existing media types used by the Servitor publisher.

The seven-area policy in .github/pre-push-gate.json is required after native CI verification. Public indexing is intentionally not applicable. For an uncommitted local review run the gate with --worktree after the native checks. Gate PASS checks policy/evidence/verification linkage; it is not a substitute for executing the integration scenarios.

Qualify the connected system with real HTTP Kernel→Volt authentication, clean archives/restores, PostgreSQL and pinned SFTP, independent Volt mirror, Windows folder synchronization, network interruption/replay, signed artifact rejection, unauthenticated-edge negative cases and helper installation/reuse. Record PASS, FAIL and NOT_RUN separately. Production credentials, signed publication and actual deployment remain operator provisioning operations.

See [README](README.md) for service commands.
