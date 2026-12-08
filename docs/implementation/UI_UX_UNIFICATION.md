# Saturn UI/UX unification

> The Telegram settings section described in this historical UI record was
> removed when transport and binding moved to the CLI-managed Gryphon gateway.

## Authority

This implementation adopts [Part 01](https://github.com/psewdon1m-exocortex/general/blob/main/PART_01_INTERFACE_AND_INTERACTION_UNIFICATION.md)
and every PNG template linked from that document. The source specification in
the repository root is read-only and is not copied or modified here.

Where a reference image and prose differ, the prose is authoritative. Saturn
does not claim an external dependency is healthy when no validated connection
exists.

## Material-divergence decision — login view, 2026-09-02

The updated Part 01 login-page contract and `example Log in page.png` place the service
brand above an exact `560x268px` authentication panel. The existing Saturn view
instead placed its icon, wordmark, reachability and explanatory copy inside a
generic padded panel, so the visible composition, hierarchy and control geometry
were materially different.

The operator explicitly requested adoption of the updated Part 01 login contract.
Saturn therefore keeps its image in the `100x100px` brand box, keeps the
wordmark and icon outside the panel, and leaves only reachability, one empty
masked Access Key control and one submit action inside the panel. The change is
limited to web presentation and focus/error handling: owner-authentication API,
cookie sessions, rate limiting and storage boundaries are unchanged. Rollback is
a front-end revert. Acceptance requires component tests plus browser geometry,
responsive, keyboard, rejected-key, reduced-motion and console checks.

The September acceptance used the beige watercolor planet. On 2026-10-11,
the operator explicitly replaced Saturn's artwork with
`.src/saturn-devouring-his-son.png`; its full square image now supplies the
login, sidebar, public-share header and browser icons. Export details are in
`BRANDING_SATURN.md`. This asset change does not extend to other services.

## Material-divergence decisions — existing sidebar

The operator subsequently selected the revised Part 01 boundary contract. The
desktop and revealed mobile sidebar therefore remain a `250px` border-box and
render one continuous `1px` level-one white line at the right edge. Content
still starts at `x=250`, so the boundary does not create a second seam or shift
the main track.

Adaptive sequential ordinals remain an independent open divergence: the current
Saturn menu keeps the previously selected reserved `03`. Preserving those stable
identities, adopting the revised Part 01 numbering, or staging a compatibility
migration remain viable and require a separate operator decision.

## Saturn Settings extension — 2026-09-03

Part 01 requires Appearance, Security, Backup, Updates and Logs and permits
additional service-specific sections. The operator explicitly selected
Bot connection through Gryphon as Saturn's sixth full-width section. It is inserted
after Security, is independently reorderable, and is persisted as part of the
validated Settings order. Migration `0023_telegram_settings_section` inserts it
after Security without resetting the relative order of an existing five-card
preference.

Telegram is presentation-separated from Saturn's internal Drop-code issuer:
the card displays Gryphon reachability and selects a bot already connected by
the Gryphon CLI; no bot credential enters Saturn. Telegram-user authorization
remains a separate Gryphon CLI action. The bot may activate the Gateway-owned
Drop-code capability but does not own that capability.

By the operator's decision of 2026-10-02, Storage connection is a separate
full-width, reorderable Settings card. Migration `0040_storage_settings_section`
inserts it after Security while preserving the relative order of every existing
card; older clients' six-card submissions are normalized the same way.
Security directly contains Access Key, Kernel connection, Drop upload buffer
and Trash retention groups, without an Advanced security disclosure. The
Sessions group and its revoke-all action are removed from Settings. Shared-host
recovery belongs to the root-only `sudo servitor tui`; Saturn exposes no helper
recovery form or proxy route. Updater publishes independently encrypted files
through Gateway under `# sync inner services/updater`, `# sync inner services/neptune`,
`# sync inner services/gryphon` and `# sync inner services/wyvern`. Storage configuration and upload limits remain available
to an already authenticated owner session. The
Access Key rotation dialog remains the narrow exception: it always asks for the
exact current key inside the operation, rotates the session and revokes the
other owner sessions.

The upload-limit controls use
integer GiB fields for local buffer capacity and maximum file size, validate
that a single file stays at or below the 90% refusal watermark, and shows the
authoritative capacity returned by the Gateway. Saving affects both owner and
Drop uploads without a process restart; environment values remain bootstrap
fallbacks only.

## Startup accent — operator request, 2026-10-11

The startup screen uses neutral text while Saturn obtains the operator's
configured accent from `/api/v1/auth/public-appearance`. The validated color is
applied before the login, owner shell, Drop Point or public-share view mounts.
The owner shell initializes its appearance from that same color while the full
preferences load, and applies subsequent saved accent changes in a layout
effect before browser paint. Mounting the shell therefore does not reset the
selected color to the blue baseline.

The appearance request is cancellable and bounded to five seconds. An invalid,
failed or stalled response opens the UI with the baseline color; a late response
cannot overwrite that startup decision. The current server setting supplies the
initial appearance without relying on browser storage.

Verification: the production web build, lint for the changed TypeScript files
and all 78 web tests passed. Isolated Chromium sampled animation frames at
1440 and 390 px with delayed public appearance and owner preferences responses.
Login, existing sessions, the login-to-owner transition, Drop Point and both
public-share variants used the selected accent from their first rendered frame;
the initial loading text stayed neutral. No uncaught browser errors occurred.

## Visual scrollbar suppression — operator request, 2026-10-11

Saturn hides native scrollbar tracks and thumbs throughout its web UI, including
the page viewport and nested scrolling areas such as Trash, Storage, Settings
logs, previews and dialogs. The shared stylesheet uses `scrollbar-width: none`
and the WebKit scrollbar pseudo-element. Existing overflow rules, scrollable
content and native wheel, trackpad, touch and keyboard behavior remain intact.
The operator requested this change specifically for Saturn; it does not change
the presentation policy of other services.

Verification: the production web build and all 73 web tests passed. Isolated
Chromium checked all primary destinations, Documentation, login, Drop Point
and both public-share variants at 1440, 390 and 320 px. A 100-record Trash list
retained wheel, Page Down and mobile swipe scrolling with its last Restore
action reachable; a 100-event nested log viewport retained keyboard scrolling
and had no reserved scrollbar gutter. No uncaught browser errors occurred.

## Input state

- Owner authentication already accepts one Access Key and stores only secure
  session cookies in the browser.
- The sidebar persists its fixed/auto-hide mode and a five-item order.
- Files, Drop Point, Shared, Trash and a legacy mixed Settings page exist.
- Structured audit events, the logical recovery engine and release metadata
  exist server-side, but the Settings information architecture is incomplete.
- No configured Kernel or privileged local updater is assumed.

## Normative target

- Fixed black/white/semantic palette with only `#00A8FF`-compatible accent
  customization, Space Grotesk display typography and Consolas UI typography.
- Exactly two visible outline levels: white outer boundaries and `#CCC` nested
  boundaries.
- Shared interaction geometry: `#111` hover surface, accent boundary,
  proportional growth, uniform `.985` press and a non-transforming reduced
  motion mode.
- A 250 px reorderable desktop sidebar, a keyboard equivalent, adaptive
  two-digit ordinals recomputed sequentially after every reorder and a modal mobile drawer at
  720 px and below.
- Universal reorderable cards with ordinal, four-dot handle, optional title
  divider and persisted order.
- Dashboard cards in CPU, RAM, Disk and Uptime logical order. Unknown or stale
  telemetry is named as unavailable and is never rendered as zero.
- Settings cards in Appearance, Security, Storage connection, Backup, Gryphon Connection, Updates and
  Logs logical order, with no page-level save action.
- Access Key only authentication. Credential fields always open empty and no
  credential is persisted in browser storage. The key is required only as an
  explicitly supplied opaque exact value: the UI has no length, composition,
  character-set, URL-safe/ASCII, strength/entropy or denylist validation and no
  strength meter or composition hint; it never trims or normalizes the value.
- Kernel reads expose only non-secret URL, public identity, reachability and
  revision. Token replacement is write-only and may activate only after remote
  validation; an unconfigured Kernel remains explicitly unavailable.
- Update discovery remains unavailable until a real least-privilege updater and
  approved registry are configured; the UI never simulates an update.

## Implementation stages and state transitions

### U1 — Foundation

Input: legacy mixed tokens and inconsistent component geometry.

Output: normative tokens, typography, two outline levels, common controls,
Chronos pointer/keyboard states, reduced-motion behavior, adaptive shell and
accessible overlays.

Verification: lint, web unit tests, typecheck and desktop/mobile visual checks.

### U2 — Navigation, cards and dashboard

Input: five persisted destinations and no dashboard/card order.

Output: Dashboard becomes the first primary destination; navigation, dashboard
cards and Settings cards persist validated unique orders. Dashboard and
Settings card ordinals recompute after moves; sidebar ordinals retain the
stable identities shown in the Saturn menu template.

Verification: migration pair, repository validation, keyboard reorder tests and
responsive browser checks.

### U3 — Settings information architecture

Input: Appearance mixed with Telegram, WebDAV, producer and session controls.

Output: seven full-width universal cards. Appearance changes only accent;
sidebar mode commits immediately. Telegram connection is a separate Saturn
section. Existing auxiliary access management remains inside Security without
displacing the five universal sections.

Verification: immediate preview/revert/apply tests and honest unavailable-state
tests for optional dependencies.

### U4 — Narrow credential contracts

Input: immutable bootstrap Access Key and no browser-safe Kernel configuration
workflow.

Output: a salted server-side Access Key verifier can be replaced atomically
after current proof and matching replacement entries; other sessions are
revoked. Kernel URL/token operations are separate, CSRF-protected, recently
reauthenticated and never return token material.

Verification: credential rotation, rollback-on-validation-failure, session
revocation, response redaction and audit tests.

### U5 — Operational surfaces

Input: audit and recovery/update capabilities not consistently exposed in the
owner UI.

Output: bounded polling log stream with cursor deduplication and same-origin
export; backup and update controls reflect only executable server capability.

Verification: bounded DOM/pagination tests, no-store download checks and
unconfigured dependency states.

## Deliberate capability boundaries

- A missing Kernel credential is `not configured`, not an error-colored fake
  success.
- A missing local updater is `unavailable`; discovery and installation remain
  disabled with an explanation.
- Destructive restore is not enabled unless the server can validate the entire
  uploaded archive, create a pre-restore snapshot, establish its write barrier,
  roll back and report post-restore health in one persisted workflow.
- Disk capacity stays `unavailable` when the selected storage adapter cannot
  supply reliable total/free values.

## Completion state

The change is complete only when quality gates pass, the browser shows the same
hierarchy and interaction rules at desktop and mobile widths, no secret reaches
URL/storage/log/response output, and every unavailable operation is explicit
rather than simulated.

## Verification result — 2026-09-02

- `pnpm verify` passes: lint, monorepo typecheck, all tests and all production
  builds.
- The live local login view was checked at `1919x1034`, 390 px and 320 px. At
  reference width the panel is `560x268px` at `y=444`, reachability is
  `255x50px` at `y=466`, the field is `511x31px` at `y=578.5` and the button is
  `511x50px` at `y=635`; the half-pixel horizontal centering on the 1919 px
  export rasterizes to the documented coordinate. No viewport has horizontal
  overflow and the browser console has no warning or error.
- Invalid Access Key handling remains on the fixed-size login surface, clears
  the submitted value, preserves reachable health and returns focus to the
  Access Key field without leaking the credential into URL or browser storage.
- Universal-card pointer drag starts only from the four-dot handle; the complete
  card remains the drop target. `Alt+ArrowUp` and `Alt+ArrowDown` remain the
  keyboard equivalent.
- Migration `0017_ui_unification` was applied to the local development database.
- Kernel and updater actions remain visibly unavailable until their real
  deployment dependencies are configured; no simulated success path was added.
- Web recovery now exposes the verified Stage 5 engine through the owner-only
  persisted workflow documented in `WEB_RECOVERY_WORKFLOW.md`: fresh snapshot
  download, bounded upload, full pre-mutation validation, verified pre-restore
  snapshot, exclusive write barrier, transactional replace, rollback and
  post-restore checks.

## Settings refit verification — 2026-09-03

- The Settings route renders six independently reorderable full-width cards:
  Appearance, Security, Bot connection, Backup, Updates and Logs.
- At the local desktop viewport, the page title starts at `(280, 15)` and the
  Appearance card at `(280, 153)` with a `401px` height. Its color controls
  start at `x=322/382/728/871` and measure `40/326/123/123px`, matching the
  Part 01 ledger.
- The Access Key overlay opens with all three credential fields empty. Kernel
  token material and Telegram provider credentials are never rendered.
- The log viewport is bounded at `460px`; its header is `36px`, data rows use
  the normative `25px` cadence and outcome text accompanies semantic color.
- Migration `0023_telegram_settings_section` passed a real DEV down/up cycle
  and preserves the relative order of the five pre-existing cards.
- `pnpm verify` passes: lint, monorepo typecheck, 114 tests and all production
  builds.

## Security and Storage Settings verification — 2026-10-02

- Storage connection uses the existing universal-card header, full-width body,
  pointer/keyboard reorder and persisted adaptive ordinal. Security directly
  exposes Drop upload buffer and Trash retention; Advanced security and Sessions
  are absent.
- Component and API regression tests cover legacy/custom order preservation,
  independent Storage reorder across reload, upload/retention saves, empty
  storage credentials and invalidation of a connection test after input changes.
- Migration `0040_storage_settings_section` passed real PostgreSQL apply,
  repeat-apply and rollback tests using a temporary table, including defaults
  for new preferences and preservation of other settings.
- Isolated Chromium QA passed at widths 1919, 1100, 960, 720, 390 and 320 px
  with no page/control overflow. Security and Storage passed axe checks on
  desktop and mobile. Invalid pinned fingerprints prevent form submission;
  valid fingerprints submit without browser console errors.
- Lint, workspace type checking, web/API builds and targeted web, API, auth and
  database tests passed. Browser/API fixtures and a separate PostgreSQL instance
  kept verification independent of concurrent service-backup work.

## Backup Settings reference alignment — 2026-10-04

- The Saturn Backup card follows the basic connected, unlinked and error
  references in `.docs/src/example - settings - backups/`: Manual snapshot,
  Automatic backup to Saturn, then Restore snapshot. Desktop groups use a
  54 px gap, full-width paired status rows and matching half-width snapshot
  actions; narrow layouts use full-width actions and stack status labels.
- The hourly field uses the normalized 80 × 40 px control from Part 01 rather
  than the smaller source raster. The checkbox has a 20 px visual square with
  a 40 px labeled target; coarse-pointer controls grow to 44 px.
- Unlink is visibly destructive. A reachable Neptune daemon without a Saturn
  registration shows healthy agent reachability separately from the unavailable
  archive pipeline. Unknown/loading reachability uses a neutral indicator.
- Schedule observations, desired/applied state, retry, initialization and the
  existing snapshot/restore flows remain visible. No mirror pipeline or helper
  updater action is introduced into Saturn's basic card.
- All 43 web tests, lint, workspace type checking and the web production build
  pass. Isolated Chromium checks cover three states at 1919, 1100, 960, 720,
  390 and 320 px without overflow; desktop/mobile axe checks pass. Interval
  Enter/blur commits once, and Unlink confirmation and Restore opening work.
  Browser fixtures perform no live backup or restore operations.

## Embedded Documentation — 2026-10-11

The Documentation tab now adopts Part 01 §§5.6–5.7 and 10.7 using Kernel's
composition as a reference. It replaces summary cards with the current 18-topic
operator guide, local rendered-body search, grouped destinations and exactly
two independently scrolling, accessible regions. The available height derives
from Saturn's existing 123/112 px header and responsive content insets.
Search clear/Escape, the 30 px reading offset, continuous current-section
tracking and short-viewport stacking follow the shared interaction contract.

The original Storage, optional Storage new, Quick upload, owner authentication
and backup producer permissions retain their existing workflows. Current
Drop multi-client admission, Window host recovery, Pluto sources/tokens,
Windows one-way sync, catalog reconciliation and control-plane recovery limits
are documented in the embedded guide and relevant technical records. See
[Embedded documentation](EMBEDDED_DOCUMENTATION.md) for maintenance ownership,
verification commands and coverage limits.

## Auto-hide content width — operator request, 2026-10-11

The operator explicitly requested removal of the dark strip remaining after
the left menu closes. Saturn therefore keeps Part 01's 18 px activation area
as a transparent overlay and expands the main content to the viewport's left
edge instead of reserving 18 px. This is an authorized presentation departure
from the previous visible activation strip. The fixed sidebar still reserves
250 px; pointer/focus reveal and the narrow-screen menu overlay are retained.
The embedded operator guide describes this behavior.

## Dashboard title alignment — 2026-10-11

The shared workspace header places the Dashboard title at the same vertical
origin as Storage and Shared: a 15 px top inset on desktop and 48 px in the
narrow layout. It uses top alignment instead of the former bottom alignment,
preserving the existing 123/112 px header and divider positions. Dashboard
cards and their interactions retain their existing layout.

## Storage new context actions — operator request, 2026-10-11

The operator requested removal of card checkboxes, ellipsis buttons and the
selection action panel in Storage new. Card metadata/name clicks and
Ctrl/Cmd/Shift selection remain available without inserting a toolbar. Actions
open through right-click or Shift+F10/the context-menu key; the extended menu
retains versions, overwrite, move, copy-to-folder and confirmed group trash.
Its height is bounded by the viewport and its own scrolling stays available.
This presentation change is scoped to Storage new; the original Storage table,
toolbar and context menu retain their existing controls and handlers.

The operator subsequently requested a matching light shared-access dialog for
Storage new. Its object heading, URL panel, policy facts and immediate revoke
action use the private Storage new palette and typography. It reuses the common
dialog's focus, Escape, bounded scroll and drag behavior, and the existing share
capability/clipboard/revoke handlers. The original Storage share dialog stays
unchanged; no global dialog theme or share permission is modified.

New folder in Storage new also uses the operator-requested light dialog style:
a bounded 560 px panel, the current destination path, a labeled name field and
Create folder/Cancel controls. The top action and context-menu entry share the
existing create-folder handler; the original Storage form keeps its dark
presentation and Apply control.
