# Analytics fact cache and deployment

Migration 27 adds derived, profile-scoped activity/money versions, persisted stream
projections, and a coalesced SQLite job queue. Original polls, memberships, messages,
donations and audit records remain authoritative and unchanged.

## Invalidation and scheduling

- Finished stream keys include their own factual versions, logical group membership,
  exact clipped bounds and analytical settings. They exclude the global revision,
  follower snapshots, notes, channel-level YouTube reports and the current minute.
- Late donations replace financial projections, retaining attendance and clock facts.
  Membership changes and bot aliases invalidate streams containing those identities.
  Current labels, follower status and manual audience metadata are applied separately.
- Full finished-stream projections persist across restart. Transient rolling-window
  clips retain at most four variants per stream/table. Writes preserve a 1 GiB disk
  reserve; individual decoded projections are bounded to 16 MiB.
- Each dirty stream has one durable job. Jobs survive restart, coalesce repeated
  writes, and back off after failures. Both profiles catch up serially in batches of up to 200 ms between jobs;
  the scheduler yields between batches, prioritizes changed streams over initial
  backfill, and advances existing bounded report preparation.
- Heavy analytics uses one shared worker per physical database, separate from the
  collection/ordinary-read worker. Each worker has a 128 MiB old-generation limit.
  Overall service memory remains governed by the existing 512 MiB systemd limit.
- Period reports use a persisted chronological reduction tree. A corrected or new
  stream replaces its leaf and ancestors; unchanged subtrees retain their computed
  contributions. Moving windows reuse full subtrees and clip only their boundaries.
  Participant sets stay deduplicated; numerators/exposure remain separate for means.
- Clock membership is stored once per leaf and shared by report generations, rather
  than copied for each day/resolution. Current labels, followers and core rules are
  applied to the reduced statistics. Neutral insight and daily states do not replay
  historical minute samples. Garbage collection preserves published/in-flight roots.
- Overview records include simultaneous viewer/chat peaks with observation dates.
  They persist independently of money/followers/notes and are prepared in the same
  background pass; only factual activity changes revisit their associated streams.

Browser snapshots remain profile-scoped. Dynamics transfers the displayed month;
older months and seven-row return comparisons load on demand. Time transfers clock
summaries and loads visitor pages separately. Private ETags permit unchanged reads
without retransmitting bodies. All existing unprojected API responses remain available.
The shell retains up to 24 visited screen scopes, so returning to a cached screen
or profile renders its reports before the changes request completes. Navigation
revalidates without bumping the mutation revision or blocking the profile selector;
manual refresh and mutations still invalidate reads. Overview and stream charts
restore their cached values synchronously. Snapshots are memory-only, are cleared
on logout, and never substitute another profile's data. A first visit or full browser
reload still needs authentication and the initial server response.

Category online uses measured viewer-minutes divided by known sampled minutes.
Known zero counts; missing data does not count as zero. Chat presence and video
viewership remain different signals, with coverage shown for incomplete observations.

## Reproduction

Run `pnpm benchmark:analytics` after installing the pinned Node/pnpm versions. It
creates an isolated database in a temporary directory and exercises the real worker
clients of both profiles, then removes the fixture. No production data is used.

Measured during this change on 10,000 finished streams split across two profiles:

| Measurement | Result |
| --- | ---: |
| Initial fact/report preparation | 101.9 s |
| Cached profile report p95 (worker RPC) | 1.15 ms |
| Collection-worker metadata p95 during preparation | 56.3 ms |
| Largest displayed-month response | 30,269 bytes |
| Changed historical stream, including refreshed report | 759 ms |
| Late donation, including refreshed report | 784 ms |
| Both profile reports after worker restart | 525 ms |
| Observed whole-process RSS, including workers | 297.2 MiB |

This scalability fixture has one recorded minute and one viewer sample per stream,
without initial chat/presence; correction phases add one message and a late cash tip.
It measures queue/cache scaling, not the cost of importing
10,000 long, busy broadcasts. Separate correctness tests compare chat, presence,
weighted means, money corrections, links, clipped periods and restart behavior with
raw calculations. Initial preparation cost depends on actual recorded activity.

## CI and rollback

Coverage artifacts live one day. `server-bundle` is validated on pull requests but
uploaded only for direct main/dev runs and retained seven days. Deployment/bootstrap
select a successful exact-main-SHA push/manual Quality gate run with a live bundle.
Expired/missing bundles fail before host mutations: rerun Quality gate on that exact
main SHA and retry deployment. Previously deleted artifacts are not deleted again.

Preserve the existing receiver's release/database rollback checkpoints. Returning to
a release with an older supported schema requires its matching database checkpoint;
do not simply point old application code at a newer-schema database.

## Read-path refinements

Migration 28 adds a separate durable attendance revision for Overview. Viewer samples
no longer invalidate its historical message/participant totals; chat, presence,
identity/bot membership changes and deletions still invalidate them. Existing source
rows and the fact-cache layout are retained.

Browser reports use explicit live-period identities rather than comparing dates to
wall time. Rolling 7/30-day reads keep exact moving bounds for freshness while their
last snapshot remains visible. Only the latest request for a shared preview may
save it in memory and IndexedDB. A local write or a server version change invalidates
an in-flight preview. The first version received during a read establishes its baseline.
Sidebar tabs no longer wait through a 150 ms debounce.
People and donation lists use a bounded profile/domain/version cache (4 MiB total,
1 MiB per value), cleared on logout; editor state is never cached. Donation rows do
not wait for connection status. Merge candidates load only in Accounts.

Subscriber totals have independent versions. Activity updates fetch a compact stream
band projection instead of reloading both subscriber periods; background period
preloading is preserved. Hosted stream profile matching uses one authorized request,
checks access to both profiles and returns an explicit JSON string/null. Local
collectors retain the legacy matching fallback.

## Service accounts and attendance roster

Schema 35 keeps broadcaster identities and the existing Twitch service-chatbot
list out of audience rows in both bot modes, including current chat, recent events,
people pagination and merged identities. YouTube's existing StreamElements aliases
are treated the same way; ordinary YouTube nicknames do not establish bot status.
Human/neutral overrides apply to optional audience bots, not service accounts.
Facts, aliases, provider samples and manual classifications remain stored.

Only optional audience bots participate in the existing viewer correction. Chat
service connections are not evidence of video viewership and are never subtracted
from provider samples as audience bots. The existing single broadcaster baseline
correction is preserved. The stream list skips all membership joins when no optional
bot needs correction; otherwise it materializes only their poll memberships.
Schema 35 repairs affected stream projections once; unchanged per-stream facts
and reductions remain reusable. Small period replies are invalidated.
Older binaries require the existing matching database rollback checkpoint.

Rolling-core membership has its own bounded cache and a compact attendance-only
reduction path. It skips clock membership expansion, insight generation, participant
paging and presentation finalization. The warmer prepares this roster before its
landing report. Core rules, manual overrides and minute-stable bounds are retained.
Membership lookups use sets; report tags load in one recursive batch; workspace
statements are reused and sorting indexes are built only when requested. Stream
insights run in the analytics worker, alongside the reusable stream facts.
Participant classification batches depend on the visible identity set and relevant
versions; a new report object or reordered rows no longer starts another request.

`node scripts/benchmark-audience-read.mjs` creates and removes an isolated fixture
of 12 two-hour streams, 80 chat participants (three service accounts), and 115,200
poll memberships. It measures uncached core reads, not browser or network latency.
`STREAM_PANEL_BENCHMARK_ROOT` can select a separately built baseline checkout.
Do not interpret fixture ratios as a guarantee for production or every screen.
