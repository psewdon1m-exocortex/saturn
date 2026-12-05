# Execution accounting and release qualification

The following retained table records Saturn 0.2.17. The 0.2.18 update follows below.

Ordinary CI keeps every assertion and its actual execution status. In the
current Linux workspace run, 2063 assertions pass and 98 are NOT_RUN. Neither
ordinary success nor the reviewed qualification below changes NOT_RUN into
PASS. `fullCiAccepted`, `fullQualificationAccepted` and `readyToDeploy` in the
original Stage 13 report keep their original meanings and values. The existing
`ci-workspace-accounting.mjs --require-full` check remains strict.

Release eligibility has an additional explicit, reviewed qualification for
those 98 identities. This is necessary for retained tests, Windows-only
execution, historical scoped predicates, an externally driven receiver, and
the owner's deferred performance target. The release workflow runs the full
ordinary quality and exact-image Stage 13 checks first, then runs
`ci-workspace-release-qualification.mjs` with the checked-in package8 manifest.
No required automatic regression is deleted or newly skipped.

The additional verifier refuses failed or diagnostic Stage 13 results,
incomplete closure, another commit/version, changed or unlisted tracked
source inputs, missing or duplicate case identities, changed test hashes,
unbound evidence, a changed runtime relative to the accepted F17 baseline,
and unknown dispositions. Source and evidence bytes are bound by SHA256. The
runtime comparison reads the historical Git objects and preserves binary
bytes; its only normalization is terminal CR/LF. The manifest and evidence
are reviewed QA attestations derived from retained local reports, not new
executions of those historical tests.

The current reviewed dispositions are:

| Scope | Count | Meaning |
|---|---:|---|
| Current managed-owner SQL/OS assertions | 8 | Separately executed on the current source with actual joined exit0; not execution inside the ordinary Linux workspace run. |
| Retained individual assertions | 85 | Actual earlier passed assertions, with current source/dependency impact review; not a current invocation PASS. |
| Retained historical scoped predicates | 3 | Original cycle9 retention and two independently continued registry recovery predicates. The old whole registry command failed; no missing numeric exit or fresh Vitest PASS is invented. |
| Externally controlled completion receiver | 1 | A controller entry, explicitly not a standalone native product assertion. Real client/content/lifecycle coverage is retained from the accepted native composition; this entry is not labeled PASS. |
| Owner-deferred sustained50files/s target | 1 | `WAIVED_BY_OWNER / PERFORMANCE_TARGET_DEFERRED`, not performance PASS. Integrity, source identity, retry and lifecycle checks are required. |

The receiver and waiver are limited to their exact case identities. Scoped
historical predicates are also limited to the three reviewed identities.
Unexpected conditional cases require new review; there is no fallback skip
list or ordinary-success override.

The release-qualification result reports
`QUALIFIED_WITH_EXPLICIT_RETAINED_CREDIT_AND_OWNER_DISPOSITIONS`, preserves
the ordinary counts and includes each non-PASS disposition. It is not a
claim that package8 is accepted or production is ready. Final signed-artifact
installation/discovery, the current joint user journey, complete claimed
data/identity/history readback, compatible rollback, normal drain, cleanup,
the release handoff and direct deployment approval remain separate gates.

## Saturn 0.2.18 source-bound runtime update

Ordinary CI accounting and release eligibility are separate. A conditional test
without its required inputs stays `NOT_RUN`, with `pass: false`. Retained evidence,
current scoped execution and the owner's exact performance waiver have explicit
dispositions; none changes the original execution report.

Version 1 required every runtime input to equal the accepted baseline, apart from
trailing line endings. That remains its rule. Version 2 additionally requires an
exact review for **every** functionally changed runtime file: baseline and current
SHA256, impact analysis and a named current execution. Unreviewed changes fail.
An execution binds current runtime and test bytes, successful joined process
exit, and tracked raw test reports containing the actually passed assertions.
Changed source, unsuccessful reports, missing test inputs and duplicate or unknown
reviews fail closed. The verifier never supplies a generic skip or PASS fallback.

Saturn 0.2.18 adds a read-only device-scoped metadata resolver in seven runtime
files. It also includes the saved-backup HTTP413 ingress correction previously
held in6ba54ac: one Nginx template and two qualification drivers. The conservative
runtime-input classifier therefore requires ten explicit change reviews.
Current qualification executes 37 scoped unit assertions and two
isolated integrations: an indexed 100k PostgreSQL catalog with dump/restore, and
the production Windows reader over actual HTTPS against 100k physical files.
A third current integration executes eleven actual Node/Nginx assertions on two
pinned proxy hops:37,499,816 saved-backup bytes, exact auth/receipt/body SHA,
128MiB update limits,16MiB ordinary limits, and no committed mutation replay.
The three conditional integrations still remain `NOT_RUN` in ordinary CI; their
release disposition is `CURRENT_SCOPED_ASSERTION`, backed by the raw report and
the exact executed source inputs. Execution records retain the Git base observed
at execution and bind every tested worktree input by SHA; they do not claim that
a later qualification-metadata commit already existed during the execution.
Previous retained credit is reviewed against
the additive read-only change; it is not represented as fresh historical testing.

The release workflow must separately pass full current-source CI, PostgreSQL and
pinned Settings consumers, build and sign immutable assets, verify the published
signatures and digests, and complete the current-artifact install/readback/drain
checks. Qualification alone returns `readyToDeploy: false`.

Deploy Saturn before enabling Neptune's new client optimizations. Existing
clients retain their former protocol; unsupported metadata resolution falls back
conservatively. The server bundle continues to pin its separately qualified
Linux helper; the Windows desktop release is independently versioned and tested.
