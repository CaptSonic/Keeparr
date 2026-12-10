# Maintainerr Sonarr follow-up deletion

- Follow-up cleanup rechecks the durable pending row after network reads, handles
  failures per series, logs sanitized outcomes, and removes confirmed target cache
  rows immediately. `syncArr` cleans before its read pass and reports partial
  cleanup errors without discarding healthy refreshes. `lib/job-polling.ts` uses
  sequential cancellable timers; Control Center aborts preview/start/poll reads
  on unmount and invalidates executable display state on lost connectivity.

- Collection vetoes use the distinct `blocked_collection` preview status. Admin
  preview rows with `plex_collection_protected` expose optional `collectionBlockers`
  (ratingKey/title/year/reason), tracing root ineligible members through overlaps.
  Control Center status tooltips and expandable `CollectionProtectionDetails`
  show these localized causes, years and media IDs without extra requests or
  approval actions. Native details/summary supports keyboard/touch; actual Keeps remain
  `blocked_keep`. The narrow non-admin ItemDecision DTO does not expose blockers.
  This presentation change must not alter release eligibility or approval gates.

- Sonarr instances optionally carry `deleteAfterSourceId`; only an explicit target
  mapping enables deletion of series AND files after source removal. Configure
  on Sonarr4k, never infer roles from names/order. API rejects missing/self/shared-URL
  sources and chains. UI explains destructive behavior; default is disabled.
- `lib/sonarr-cleanup.ts` tracks acknowledged/recovered membership adds in
  `maintainerr_sonarr_cleanup` (no media FK); membership removal cancels work.
  `syncArr` executes it with fresh validated Sonarr listings, stable TVDB matching,
  previous source-presence evidence, URL binding and household Keep vetoes.
  Errors fail closed; pending work survives restart/Plex removal/audit pruning.
  Old historical hand-offs are not retroactively enrolled. Tests cover guards,
  cancellation, retries, identity matching, API flags and settings round-trip.

# Tracearr watch provider

- `lib/job-progress.ts` persists current phase/count/optional total separately
  from job history under `job_progress:<id>`. Job status API exposes it; Jobs &
  Cache and Maintainerr Control Center poll it. No fabricated cursor percentages.
- Full scans verify series with `itemExists` and reconcile explicit present keys
  (not second-resolution timestamps). Empty sections need independent cached-title
  verification before removals. Errors never authorize the removal sweep.
- Maintainerr counters advance after acknowledged batch writes and transactional
  bookkeeping; errors retain counts and the durable journal. Startup marks any
  running progress interrupted, including interactive selected hand-offs.

- Plex watch provider is explicit (`plex_watch_source`, default `tautulli`).
  `lib/tracearr.ts` uses public API v2 bearer authentication, server discovery,
  cursor-paginated users/history, account `external_user_id` correlation and streams.
- `tracearr_server_id` selects exactly one Plex server, not a union of server-local
  rating keys. Administrator must match it to Keeparr's Plex server. Down/unknown,
  historical/missing servers and unsafe/partial responses fail closed.
- `lib/watch-source.ts` is the shared live-playback seam for Maintainerr/archive.
  No cross-provider fallback. Fingerprint covers Tracearr credentials, selected
  server and Keeparr Plex identity; successful full sync is required after changes.
- Tracearr API keys are encrypted at rest and never returned to the browser.
- `lib/tracearr.test.ts` covers identity isolation, pagination, cache replacement,
  live vetoes, source selection and failure paths. No live deployment is implied.

# CLAUDE.md — Keeparr contributor guide

Keep this file and README.md in sync when you change behavior, schema, routes,
or settings keys.

## What Keeparr is

- Connector requests reject redirects and can be restricted by the runtime
  `INTEGRATION_ALLOWED_ORIGINS` list. Keep LAN/Docker targets available by default.
- Archive settings are bounded by `ARCHIVE_ALLOWED_ROOT` and
  `ARCHIVE_TEMPLATE_ROOT`; publishing uses a no-overwrite hard link, then
  removes the staged entry. The watch-source fingerprint is keyed using
  `SESSION_SECRET`; a fresh watch sync is required on upgrade.

Media-server-login web app (Plex/Jellyfin/Emby) for deciding what media to **keep**
and reporting what can be reclaimed. Report-only by default. The optional Maintainerr
bridge changes collection membership, not media files; the separately approved Sonarr
archive workflow removes episode files through Sonarr and manages only Keeparr-owned
manifested Plex placeholders directly. Keep is **per-user** but
protective: an item is kept (safe) if **anyone** keeps it, and you can only
remove **your own** keep. Per user the states are **mutually exclusive**:
none / keep / "don't care" / **"OK to delete"** — the last is the original Seerr
requester signing off ("I'm done with it"), offered **only on items that user
requested** and **only when Seerr is connected**. "OK to delete" does NOT override
anyone else's keep (a marked item stays protected while someone keeps it); it's
surfaced on Big Picture (with who marked it) and filterable on Browse (by you / by
anyone — the by-anyone view never reveals who). "Don't care" ("skip the rest") is
per-user. See README.md for the feature overview.

## Canonical rules

- Bulk re-add approval uses `POST /api/admin/maintainerr-preview` with
  `action: 'approve-readds'` and `members: [{ collectionId, ratingKey }]` (1–10000).
  Validate all members against one fresh live plan before persisting approvals
  transactionally; stale selections fail entirely. No remote writes or gate bypass.

- Running Sonarr series (`continuing`/`returning`/`returning series`) must never
  enter Maintainerr full-title removal. Track automatic observation normally,
  then queue archive targets for admin preview/execution only. The archive dashboard
  also shows observing candidates with due dates and candidates awaiting a successful
  sync; these are display-only, never execution targets before maturity.
  Revalidate current rules, trusted watch data, selected library, and Keep before
  automatic-source archive execution. Do not create requester releases on behalf of users.
  `automaticArchiveTargets` defaults to mature targets only; `includeObserving`
  is enabled only for the dashboard. Automatic rows expose `observationStatus`
  (`waiting_for_sync`/`observing`/`ready`), `firstEligibleAt`, and `dueAt` (Unix
  seconds, nullable before the first successful sync). Deduplicate matching rules
  using the earliest persisted due date. Dashboard reads must not mutate clocks.
  Live-verified automatic matches, not visible Maintainerr preview rows, drive
  `reconcileMaintainerrRuleTracking`; preserve archive-only clocks across jobs.

- Automatic Maintainerr movie hand-off preserves live Plex collections, including
  smart collections. Destination-title exclusions are scoped to each movie library: hand-off
  queues must not protect their own unrelated members. Only exact titles of
  selected/previously owned Maintainerr targets are excluded, not Keeparr prefixes.
  Ignore Agregarr-managed collections identified by collection
  labels starting with `agregarr` (case-insensitive), not by title or movie labels.
  Also ignore thematic collections whose titles start with `Based on` (case-insensitive).
  Read collection metadata when listing labels are absent; failed reads still pause
  reconciliation. All present members must be eligible including observation;
  protection propagates through overlaps. Unknown members veto automatic hand-off;
  failed collection reads pause reconciliation. Explicit requester/campaign
  releases remain individual decisions. Foreign manual members remain untouched
  except for archive safety exclusions in Keeparr's target Maintainerr collections.
  `MediaBackend.movieCollections` is optional and implemented only for Plex.
  Radarr film-series metadata is not used for collection protection.

- **Categories are the user's actual Plex libraries — never hardcode "Movies /
  TV / Anime".** Everyone's library setup differs; the feed filters and library
  sidebar are driven by `getPlexSections()` (section ids). `library_kind`
  (movie/show) is Plex's own section type and may be used internally (e.g. to seed
  some movies into the mixed feed), but it is not a user-facing taxonomy.
- All SQL lives in `lib/queries.ts`. Don't write SQL elsewhere.
- All external HTTP lives in `lib/plex.ts`, `lib/jellyfin.ts`, `lib/tautulli.ts`,
  `lib/seerr.ts`, `lib/arr.ts` (all built on `lib/http.ts` `fetchJson`). One
  deliberate exception: the poster proxy (`app/api/image/route.ts`) streams the
  upstream image bytes itself (fetchJson is JSON-only).
- All settings access goes through `lib/settings.ts` (typed getters; secrets are
  encrypted via `lib/crypto.ts`). Never read raw setting keys in routes.
- Route handlers are thin: auth-guard → call lib → return JSON. Use
  `requireUser` / `requireAdmin` from `lib/auth.ts` and `errorResponse` from
  `lib/route-helpers.ts`.
- Every route handler that touches SQLite/native code sets
  `export const runtime = 'nodejs'`.
- `lib/session.ts` must stay Edge-safe (Web Crypto only) — it's used by
  `middleware.ts`. No `node:` imports there.
- Tests use a real in-memory SQLite (`__setTestDbToMemory()`), never mocks for
  storage. Route tests mock only `next/headers` (the cookie jar) plus, where a
  test would otherwise hit the network or the real data dir, the
  network-facing lib clients (plex/jellyfin) or path config — never storage.
- User-facing UI is bilingual German/English. Keep API/domain ids and status codes
  stable; map them to translated labels at the UI boundary (`lib/ui-labels.ts`).
  Browser locales normalize to `de` for `de*`, otherwise `en`. Before login use
  `localStorage` key `keeparr.locale`; after login persist `users.locale` via
  `PUT /api/preferences/locale`, and give the account preference precedence.
- User-facing dates, relative times, numbers, and byte sizes use the locale-aware
  helpers in `lib/i18n.ts`. Do not introduce `toLocaleString()` without an explicit
  locale or use the legacy `formatGB` / `formatSize` helpers for visible UI.
- **Smart Reclaim safety is a hard query invariant:** `queryReclaimQueue` excludes
  a title when *any* `keeps` row exists. Never weaken this to a caller-only keep.
  Its score is deterministic and explainable: size 5–30, any requester release 30,
  watch age 5–25, terminal *arr status 10, material size mismatch 5. Optional
  integrations are neutral; watch scoring activates only after the `watch` job has
  completed successfully. Keeparr never executes a deletion.

## Architecture

```
middleware.ts        gate all routes behind a valid Plex session (Edge runtime)
instrumentation.ts   start the job scheduler on boot (Node runtime only)
lib/
  config.ts          env-derived config (DATA_DIR, SESSION_SECRET, APP_URL)
  db.ts              better-sqlite3 singleton + schema + test helpers
                     (+ closeDbForSwap() so backup restore can swap the db file)
  queries.ts         ALL SQL
  types.ts           shared DTOs
  format.ts          legacy non-UI formatGB / formatSize helpers
  i18n.ts            de/en messages, locale detection, interpolation + Intl formatters
  ui-labels.ts       stable job/health/status ids → localized UI labels
  crypto.ts          AES-GCM encrypt/decrypt for stored tokens
  session.ts         signed cookie (Edge-safe, Web Crypto)
  auth.ts            session read/write + requireUser/requireAdmin (Node)
  settings.ts        typed settings accessors (+ secret encryption)
  login.ts           pure access-control decision (decideAccess) — unit tested
  plex.ts            plex.tv OAuth + PMS read API + size summation helpers
  jellyfin.ts        Jellyfin/Emby client (MediaBrowser API): auth + server info +
                     users (+ library/item/watch reads added in later phases)
  tautulli.ts        watch-history client
  seerr.ts           requests client
  arr.ts             Sonarr/Radarr v3 client (shared) + pure normalize fns (fetchSonarr/fetchRadarr/testArr)
  quality.ts         pure resolutionBucket()/RES_ORDER (shared by Browse + Big Picture quality grouping)
  version.ts         update check vs GitHub Releases (compareSemver + getVersionInfo,
                     in-memory ~6h cache, never throws — /api/about + health check)
  health.ts          healthIssues(): standing admin warnings derived from job_state/
                     settings/version cache (no live probes); each has a docSlug →
                     README anchor
  backup.ts          SQLite backup/restore: createBackup (online db.backup), list/
                     delete/prune (retention), restoreBackup (pre-restore snapshot →
                     closeDbForSwap → copy → reopen+migrate); files in DATA_DIR/backups
  mediaserver/       backend read seam: types.ts (MediaBackend interface + BackendSection/
                     BackendItem), plex.ts (adapter over lib/plex), jellyfin.ts (adapter over
                     lib/jellyfin; serves Jellyfin AND Emby), index.ts getBackend() factory
                     (by media_server_type). The sync engine reads through this, never a
                     backend directly.
  sync.ts            job runners (backend-agnostic via getBackend()): syncRecentlyAdded /
                     syncLibrary / syncSizes / syncWatchHistory / syncSeerrRequests / syncArr
                     (+ syncSeerrRequestsForUser: warm one user's request cache on first login).
                     syncLibrary aborts on zero sections + skips tombstoning
                     empty-but-200 sections; syncArr keeps a failed instance's cache
  jobs.ts            job registry + runJob/runWithState (single-flight) + isDue/dueJobs
  scheduler.ts       per-job scheduler (interval or daily HH:MM); fires due jobs each
                     minute; resets stale 'running' job rows at boot (resetInterruptedJobs)
  cards.ts           MediaItem → MediaCardData (+ proxied poster URL)
  storage.ts         fs.statfs free/total per filesystem (Node-only); dedupes mounts
  cache.ts           on-disk poster cache (read/write/clear/stats) — Node-only
  route-helpers.ts   errorResponse
app/
  login/             Plex PIN login (popup + poll)
  page.tsx           home: AppShell → KeepView (no-scroll single-screen)
  library/           AppShell → LibraryBrowser (Browse; Grid/List view toggle, library
                     selection via rail, + Sonarr/Radarr quality/tag/monitored filters)
  search/            AppShell → SearchResults
  stats/             AppShell → StatsView (full-width dashboard)
  reclaim/           AppShell → ReclaimQueue (explainable, protected-title-safe queue)
  campaigns/         AppShell → CleanupCampaigns (snapshot/review/grace/report workflow)
  api-docs/          interactive API reference (Scalar over /api/openapi.json;
                     session-gated server component + client dynamic import)
  settings/<tab>/    admin Settings sub-tabs: general, users, connections, maintainerr,
                     jobs, logs, about (+ /settings → general). admin/* → redirects.
  api/...            route handlers (see below)
components/          AppShell (rail + top bar + user menu), MediaCard (grid), MediaRow
                     (Browse List view), MultiSelect (grouped checkbox-dropdown filter),
                     useKeepState (shared keep/skip hook), KeepView,
                      LibraryBrowser, ReclaimQueue, CleanupCampaigns, StatsView, UsersManager, SearchBox,
                     SearchResults;
                     breakdown.tsx (shared keep/reclaim visual language: StackedBar,
                       Donut, LegendRow + the TONE palette — used by KeepView's totals
                       column and the StatsView dashboard);
                     settings/ (SettingsLayout + General/Users/Connections/MaintainerrControlCenter/JobsCache/Logs/About panels;
                       managed libraries + storage + Sonarr/Radarr instances + MatchHealthCard live
                       inside the Connections panel)
```

The chrome is a Sonarr/Radarr-style left rail (logo → Keep; Keep / Browse[expand
→ libraries] / Big Picture / Settings) + a top bar (search + user menu). `AppShell`
(client) wraps every page; the Keep page renders inside it with no page scroll.

## Database schema (`lib/db.ts`)

- `media_items` — one row per **series or movie** (no episodes). `size_bytes` is
  the summed total. Tombstoned with `removed=1` when gone from Plex or retained
  there only as trash metadata (`deletedAt` or no available file part). The full
  Library sweep aborts if the backend reports zero sections, and skips the
  removal check for scanned sections that returned zero items — an empty-but-200
  hiccup (e.g. PMS mid-restart) must not tombstone a whole library.
- `keeps` — per-user keeps. PK `(plex_user_id, rating_key)`; index on
  `rating_key`. An item is protected if **any** row exists for it; each user
  manages only their own keep. (Was a single global row per item; `migrate()`
  rebuilds the legacy table, carrying `kept_by` → `plex_user_id` — inside one
  transaction, so a crash rolls back to the intact legacy table; an orphaned
  `keeps_new` from an older crash is dropped and the rebuild redone.)
- `user_skips` — `(plex_user_id, rating_key)`; per-user "don't care". Mutually
  exclusive with that user's keep + "OK to delete" (the keep/skip/mark-delete routes
  clear the others).
- `user_deletes` — `(plex_user_id, rating_key)` + `marked_at`; per-user "OK to
  delete" (the requester signing off). Only settable on an item that user requested
  (`isRequestedByUser` gate, from `seerr_requests`). Mutually exclusive with that
  user's keep/skip. Indexed by user (`idx_deletes_user`) and item (`idx_deletes_item`,
  for the by-anyone view + the attribution join to `users`). Excluded from that
  user's feed (`FEED_ELIGIBILITY`).
- `users` — media-server accounts (`plex_user_id` is the internal id — historically
  Plex, now the Plex/Jellyfin/Emby account id); `is_admin` (first login / server owner),
  `enabled` (admin can block an account; Owner is exempt), `session_epoch` (bumped to
  invalidate that user's outstanding tokens — "sign out all devices" and admin-disable
  both bump it; session tokens carry the epoch at mint time and `getSessionUser` rejects
  a mismatch). Migrated via guarded `ALTER TABLE`.
- `watch_history` — `(plex_user_id, rating_key)` `plays` + `last_watched`, from
  **Tautulli (Plex)** or **native `UserData` (Jellyfin/Emby)** — `syncWatchHistory` uses
  `getBackend().getWatchData()` (native) and falls back to Tautulli when the backend has
  none. Powers the Browse **Watched** filter + the per-card watched badge (by you) and the
  Big Picture **never watched by anyone** metric. Indexed by user (`idx_watch_user`) and by
  item (`idx_watch_item`, for the by-anyone lookup). UI watch surfaces gate on
  `isWatchAvailable()` (Tautulli for Plex, native otherwise).
- Maintainerr hand-off filters Keeparr release candidates by the newest
  `watch_history.last_watched` across every user. `maintainerr_watch_age_days`
  defaults to 180; missing rows mean never watched. It reuses
  `getReclaimSignalReadiness().watch`. Readiness is anchored by the persisted source
  fingerprint written only after an atomic successful refresh, so a later `running`
  or failed refresh keeps using the last trusted cache. A missing/mismatched fingerprint
  still means no additions and withdrawal of Keeparr-owned memberships. Maintainerr
  rules remain disabled; Maintainerr owns
  only collection visibility, grace period, handling, and deletion.
- Automatic Maintainerr candidates are separate from Smart Reclaim scoring:
  Every automatic match additionally vetoes ANY user's watch newer than
  `maintainerr_watch_age_days` (default 180), including requester-rule matches
  and automatic archive targets. Plex plans also read Tautulli `get_activity`:
  episodes map to their series; paused/buffering sessions also veto. Live-read
  errors abort before writes; previews never advance/reset observation clocks.
  `requester_unwatched_180d` matches when at least one cached Seerr requester has
  no watch newer than the configured requester threshold (default 180 days);
  `global_unwatched_540d` matches when no user has a watch newer than the household
  threshold (default 540 days). The historical rule IDs stay stable for existing
  tracking/history. `maintainerr_automatic_rules` stores independent movie/show
  enable flags, inactivity days (1–3650), and observation days (1–365).
  Both include never-watched. The hard global Keep veto
  is enforced in SQL. `maintainerr_rule_tracking` persists an independent
  `first_eligible_at` per `(rating_key, rule)`; only a real, trusted Maintainerr run
  reconciles it, never preview. A rule must remain true for
  the media kind's observation period (legacy `maintainerr_observation_days` is the
  fallback; default 30) before hand-off. Changed rule groups reset only that kind's
  clocks and clear all pending one-time approvals. Lost trust,
  Keep, or a watch that breaks the rule resets its clock. Restrict clocks to
  selected target libraries. Explicit requester/campaign releases are not delayed
  by this observation period.
- Maintainerr previews omit stale ownership-only rows when the remote member is
  already absent; they require no decision/write and a successful real run retires
  them from `maintainerr_managed_items`.
- `seerr_requests` — `(plex_user_id, rating_key)` plus `source` (`seerr` or
  `admin_fallback`); cached Seerr requests (refreshed by the `requests` job;
  badges/filters read this, not live Seerr). After a fully successful all-user
  refresh, active media without a real Seerr requester is atomically assigned to
  the configured Owner/Admin. Real matches always replace this fallback, while a
  partial refresh never creates fallback rows. The first successful fallback sync
  per Owner clears that Owner's old `user_skips` for inherited fallback titles so
  they enter the Keep feed; later syncs clear skips only for newly assigned titles,
  preserving deliberate post-assignment skips. Also warmed
  for a single user on their **first login** via `syncSeerrRequestsForUser`, so
  "Requested by me" works without waiting for the daily job.
- `arr_items` — one row per matched media item with its Sonarr/Radarr metadata
  (`source`, `instance_id/name`, `arr_id`, `monitored`, `status`, `quality` +
  `quality_kind` file|profile, `root_folder`, `arr_size_bytes`, `tags` JSON). Keyed
  by `rating_key`; replaced per-instance by the `arr` job — instances that failed
  a run keep their cached rows; instances removed from settings drop out next
  run. LEFT-JOINed by `queryLibrary`
  to power Browse's List view + quality/tag/monitored/status/size-mismatch filters.
- `arr_unmatched` — Sonarr/Radarr titles that matched no Plex item. Only
  **downloaded** ones (`sizeOnDisk > 0`, stored as `size_bytes`) are recorded — they're
  media on disk Plex can't see (actionable); wanted-but-not-downloaded titles are skipped
  (just missing media). Replaced per-instance by the `arr` job (like
  `arr_items`); surfaced in Settings → Match health
  largest-first with sizes + a total. (`mediaMissingExternalIds()` reports the inverse:
  Plex items with a null `guid_tvdb`/`guid_tmdb` that can never match.) Matched via
  `media_items.guid_tvdb`/`guid_tmdb` (indexed). `size_bytes` + `instance_id`
  (scopes the per-instance replace) added via guarded `ALTER`s.
- `cleanup_campaigns` — admin-created plan metadata: target bytes, deadline, grace
  period, minimum score, creator, and active/closed timestamps.
- `cleanup_campaign_items` — immutable per-campaign Smart Reclaim snapshot keyed by
  `(campaign_id,rating_key)`: section/kind/title/year/thumb/size, score, reason JSON,
  and deterministic rank. Campaign creation snapshots **all** matching candidates;
  the target is a progress goal, not a truncation limit. A campaign with no matching
  candidates is rejected.
- `cleanup_campaign_reviews` — one explicit `release` review per campaign/title/user.
  Reviews may be added or undone only while active and through the deadline. One or
  more reviews makes an unprotected item released. Keeps are deliberately not copied
  into the snapshot: a live global keep always changes the outcome to protected,
  including after campaign closure. Closing freezes workflow state, not the keep veto.
- The optional Automation Bridge adds no tables. `listAutomationReleases()` derives
  a live, read-only desired set from closed campaign snapshots + reviews, joins the
  current non-removed media ids, reapplies the global keep veto, and deduplicates a
  title appearing in multiple campaigns to its newest closed campaign record.
- `lib/maintainerr.ts` is the optional non-destructive hand-off client.
  `maintainerr_require_mass_approval` defaults to true; only stored `false` opts
  out. Admin settings expose `maintainerr.requireMassApproval` as a strict boolean.
  Disabling skips only the mass-change approval gate for scheduled and manual
  full reconciliations, including removals. Other vetoes, uncertain-write stops
  and re-add approvals remain unchanged. Toggling clears one-time safety approvals.
  Settings select multiple Maintainerr movie/show collections (one per media library) and the `maintainerr` job reconciles
  unprotected requester `user_deletes`, `listAutomationReleases()`, and matured
  persisted automatic watch-rule matches into Maintainerr's internal membership using only
  `POST /api/collections/add` and `/remove`. It validates every collection/member
  before writing. Titles whose effective release mode is Sonarr episode archiving
  are excluded from every Maintainerr source and withdrawn from the selected collection
  even when their existing membership was manual; unrelated manual members remain
  untouched, and one `remove_title` decision still wins the conflict.
  Every remaining candidate is verified against the live media server
  (`Media[].Part[].exists` for Plex). An unavailable inventory freezes all writes
  and ownership state (never withdraw on uncertainty, which would reset grace after
  re-add). It requires `useRules=false`
  and `tagInArr=false` (Maintainerr owns
  `keepInMaintainerrOnly` visibility and `arrAction`); removes keep-vetoed
  Keeparr-owned memberships before additions and never touches foreign manual
  members. Never add calls to `/handle` or media/Servarr/Seerr deletion here.
  `previewMaintainerr()` builds the same plan without calling add/remove or mutating
  ownership; `/settings/maintainerr` renders it through the admin-only no-store
  `GET /api/admin/maintainerr-preview` endpoint; its POST supports live-plan
  approvals, explicit execution selections and explicit existing-member adoption.
  Maintainerr API calls have a 60-second ceiling because membership reads can be
  slow for large visible collections; timeout errors must identify the endpoint.
- Membership mutations are serialized per process/database, including explicit
  adoption and direct selections. Sequential batches contain at most five ids.
  `maintainerr_pending_writes` records instance URL, collection, id, action and
  plan hash before requests. Ownership/history/journal completion is atomic.
  Timeout recovery continues the same run only after fresh membership reads
  confirm all pending outcomes. Recovery persists ownership/history/side effects
  once; batch counters and in-memory target ownership are then updated without
  another POST. Partial/failed reads and non-timeout errors stop execution.
  Only journaled writes with live-confirmed target state recover automatically;
  uncertain outcomes block retries and URL changes. GET never resolves journals.
  Admin-only `adopt-members` takes an explicit bounded list of existing members,
  rebuilds live protection checks, records adoption and returns a new preview;
  it does not write remote membership or override mass-change safeguards.
- Maintainerr safety is part of that same plan: SHA-256 over sorted add/remove ids;
  mass stop at >=10 changes and >=25% per collection or >=50 globally; exact-plan
  approval is consumed before writes. Owned-but-remotely-missing desired ids are
  `readd_blocked` until a per-collection/id approval is consumed. `maintainerr_history`
  stores immutable action/block snapshots (1000 retained); identical pause/mass/re-add
  block events are deduplicated for six hours. Never infer approval from client data.
- `settings` — key/value; secret values encrypted.
- `job_state` — one row per scheduled job (`recentlyAdded`/`library`/`sizes`/`watch`/
  `requests`/`arr`/`maintainerr`/`backup`): last run/status/message/duration/result. Rows stuck at
  `running` (process killed mid-job) are flipped to `error` at boot by
  `startScheduler()` → `resetInterruptedJobs()` — the persisted flag would
  otherwise gate that job out of the scheduler AND manual runs forever.
- `job_runs` — append-only run history (last ~100) for the admin activity log.
- `maintainerr_history` — persistent Maintainerr action/safety audit snapshots; no
  media FK so history survives deletion. Indexed by time and `(rating_key, ts)`.
- `maintainerr_rule_tracking` — persistent automatic-rule observation clocks,
  keyed by `(rating_key, rule)` with a media FK/cascade. A title/rule disappears as
  soon as the trusted condition stops matching; it must then complete a fresh
  observation period before Maintainerr hand-off.
- `logs` — app-event log (`ts,level,source,message`, pruned to ~1000) for Settings → Logs.
- `sync_state` — legacy single row (id=1); superseded by `job_state`, no longer read.

The shared id across Plex/Tautulli/Seerr is the Plex **ratingKey** (mutable
across Plex library rebuilds — treat as best-effort). Sonarr/Radarr instead match
on the **stable** external ids `guid_tvdb` (shows) / `guid_tmdb` (movies) / `guid_imdb`
(both — the extra axis), which Plex sync populates. Matching tries the primary id
(tvdb/tmdb) then falls back to **imdb** (`ArrRecord.imdbId`; both Sonarr & Radarr expose
`imdbId`) — so an item Plex only matched to IMDb still resolves. **A Plex item can carry
MULTIPLE ids of a kind** (e.g. a show merged across two TheTVDB entries), so
`extractGuids` keeps ALL of them as a CSV (`"376459,407505"`) and `ratingKeysByGuid`
splits it so an arr id matching ANY of them resolves. (`ratingKeysByGuid('imdb')` spans
both kinds; `tvdb`/`tmdb` stay kind-scoped.) Keeping only one — the old behavior took the
last — meant items matched the wrong id and showed as unmatched even though the right id
was present. `extractGuids` also falls back to the legacy single-`guid` string
(`com.plexapp.agents.thetvdb://…`, `…imdb://tt…`) when the modern `Guid[]` array is absent.
`mediaMissingExternalIds` (the "can never match" count) treats an item as id-less only
when it has no tvdb/tmdb **and** no imdb.

## API routes

- **Auth is backend-aware** (`media_server_type`): Plex uses PIN OAuth; Jellyfin/Emby
  use username+password. `POST /api/auth/plex/pin` → `{id, authUrl}`; `GET
  /api/auth/plex/check?id=` → `{status: pending|authorized|denied, needsSetup, isAdmin}`
  (Plex). `POST /api/auth/setup {type, url?}` — first-run only (403 once an admin exists):
  records the chosen server type, and for Jellyfin/Emby tests+stores the server URL.
  `POST /api/auth/login {username, password}` — Jellyfin/Emby credential login (a
  successful auth IS server access; first user bootstraps owner and their access token
  becomes the server read token). `POST /api/auth/logout` (clear this device's
  cookie); `POST /api/auth/logout-all` (bump the user's `session_epoch` →
  invalidate every token they hold, then clear the cookie — "sign out all
  devices"); `GET /api/auth/me`. The Plex PIN create/poll endpoints
  (`/api/auth/plex/pin`, `/api/auth/plex/check`) and the credential
  `/api/auth/login` are per-IP rate-limited (`lib/rate-limit.ts`); login also
  buckets per-username + globally so `X-Forwarded-For` rotation can't bypass it.
- `GET /api/feed/random?limit=&section=&requestedByMe=1&largest=1` → home batch. Default (no
  params) = screen-fill mix across **all Plex libraries**, weighted toward big
  series with a guaranteed few movies. `section=<id>` limits to one Plex library;
  `requestedByMe=1` limits every feed variant to this user's cached Seerr requests
  (the Keep UI always sends it);
  `largest=1` = biggest titles regardless of library/keep-eligibility
  (`remaining` is null). Categories are real Plex libraries — never hardcoded.
- `POST/DELETE /api/keep` `{ratingKey}` — toggle **this user's** keep. POST also
  clears their "don't care" + "OK to delete" (one transaction — the keep/skip/
  mark-delete POSTs each use an atomic `apply*` query, and all three 404 on an
  unknown OR tombstoned item via `getActiveMediaItem`); DELETE removes only
  their own keep (others' keeps stay, item remains protected).
- `POST/DELETE /api/skip` `{ratingKey}` — per-user single-item "don't care"
  toggle. POST also clears this user's keep + "OK to delete" (mutually exclusive).
- `POST/DELETE /api/mark-delete` `{ratingKey}` — per-user "OK to delete" toggle.
  POST is **gated** by `isRequestedByUser` (403 `not_requested` otherwise) and clears
  this user's keep + "don't care". Does not touch others' keeps.
- `POST /api/skip-batch` `{ratingKeys[]}` — per-user skip + fresh batch (keep-loop).
  Enforces the same exclusivity server-side (`applySkipBatch` clears the user's
  keep/OK-to-delete on the batch, drops unknown/tombstoned keys); non-array →
  400 `bad_request`, >500 keys → 400 `too_many_items`.
- `GET /api/library?sections=<id,id,…>&q=&sort=size|title|added|year|library|quality|tags|status|watched&dir=asc|desc&state=keptByMe,keptOther,dontcare,okDeleteMine,okDeleteAny,undecided&kept=all|kept|unkept&keptByMe=1&skip=all|skipped|unskipped&deleted=all|deletedByMe|deletedAny&watch=all|watched|unwatched|unwatchedAny|recent30|recent60|recent90|stale90&source=sonarr|radarr&instance=&tag=&quality=&monitored=monitored,unmonitored&requestedByMe=1&hideKept=&offset=`
  — browse/search; `sections` is a comma list of Plex library ids (omit = all,
  multi-select in the sidebar). Returns `kept` (anyone), per-user `keptByMe`,
  per-user `skipped`, per-user `watched`, per-user `requestedByMe` +
  `markedForDeleteByMe`, server-wide `markedForDeleteAny` (no identity),
  **and Sonarr/Radarr metadata** (`source`,
  `instanceName`, `monitored`, `status`, `quality`, `qualityKind`, `tags[]` — null
  when the title isn't arr-matched; powers Browse's List view + quality badge). The
  Browse UI exposes a **Status** filter as a **combinable checkbox dropdown** →
  the `state=` param: a comma list of per-user decision buckets OR'd together
  (**empty = All**). Buckets: `keptByMe` (you keep it), `keptOther` (kept by
  someone else, not you), `dontcare` (your "don't care"), `undecided` (you've made
  no keep/skip/delete decision — excludes only YOUR own marks), and — only when
  Seerr is connected — `okDeleteMine` / `okDeleteAny` (your / anyone's "OK to
  delete", the by-anyone view stays identity-free). Defaults to `state=undecided`
  (hides items you've decided on). (The legacy single-select `kept`/`keptByMe`/
  `skip`/`deleted` params are still honored for back-compat but the Browse UI now
  drives `state`.) Also a **Grid/List** view toggle (remembered in
  `localStorage`; List adds
  click-to-sort column headers — all columns, sort persisted — and a poster column),
  — **only when watch data is available** (`isWatchAvailable()`: Tautulli for
  Plex, native for Jellyfin/Emby) — a **Watched** filter (`watch=`):
  watched/not-watched **by you**, **not watched by anyone** (`unwatchedAny`,
  server-wide), recency windows, `stale90`; — **only when Sonarr/Radarr is
  connected** — **multi-select** `source`/`instance`/`tag`/`quality`/`status`/
  `monitored` filters (each a comma-separated "any of"; empty = no filter; the
  quality dropdown groups values by resolution bucket with select-all), a **`match`**
  filter (`matched`/`unmatched` — In vs Not in Sonarr·Radarr), and a `sizeMismatch=1`
  toggle (Plex vs arr size diverges >10% AND >1 GB); and `requestedByMe` (Seerr).
  Items also carry `arrSizeBytes` + a computed `sizeMismatch` flag. (The arr
  multi-value filters restrict to arr-matched titles; `match`/`sizeMismatch` don't.)
- `GET /api/library/facets` → `{instances,tags,qualities,statuses}` for the Browse
  arr filter dropdowns (from `arrFacets()`).
- `GET /api/reclaim-queue?sections=<id,id,…>&minScore=0..100&offset=` — session-only
  Smart Reclaim page (40 rows). `queryReclaimQueue` first excludes every globally
  kept title, then ranks candidates by explicit signal points and returns reason
  chips plus filtered-set totals (`items`, `bytes`, `strong`). Watch points are
  enabled only when watch data is configured **and** the `watch` job's last status
  is `ok`; missing/not-yet-synced watch and missing *arr are neutral. Strengths:
  review <45, medium 45–69, strong 70+. This route deliberately does **not** accept
  `X-Api-Key` and performs no deletion.
- `GET /api/campaigns` and `GET /api/campaigns/:id` — session-only summaries/detail.
  Detail combines immutable item snapshots with the caller's review and live global
  keeps; aggregates are planned/reviewed/released/protected items and bytes.
- `POST|DELETE /api/campaigns/:id/review` — add/undo the caller's release review before
  the active campaign deadline. A keep remains the overriding safety decision.
- `POST /api/admin/campaigns` — admin-only snapshot creation (target, future deadline,
  0–90 grace days, score 0–100, optional section ids); returns 409 when no candidate
  matches. `POST /api/admin/campaigns/:id/close` is admin-only and cannot bypass the
  deadline + grace period. Both actions write app audit events.
- `GET /api/admin/campaigns/:id/export` — admin-only current CSV report. All campaign
  routes require a web session and deliberately do not accept `X-Api-Key`.
- `GET /api/automation/releases` — optional read-only pull bridge; accepts an admin
  session or `X-Api-Key`, then additionally requires `automation_bridge_enabled`.
  Returns the full current report-only set from closed campaigns with `Cache-Control:
  no-store`. Keeps and media tombstones are live exclusions; consumers must reconcile
  removals. No webhook or external write occurs.
- `GET /api/search?q=&offset=` → ranked results (exact>prefix>word>substring,
  multi-token AND), with kept + per-user skipped/watched/requestedByMe +
  markedForDeleteByMe/markedForDeleteAny flags (so search cards show the "OK to
  delete" control too). `GET /api/search/suggest?q=` → top-8 typeahead.
- `GET /api/sections` → managed libraries `[{id,title,kind,itemCount,sizeBytes}]`
  (nav rail Browse, Keep filters, Library, Big Picture).
- `GET /api/storage` → per-filesystem free/total (`fs.statfs`) + per-library used
  size; `configured:false` until libraries are mapped to disk paths.
- `GET /api/overview` → per-library, per-user keep breakdown + disk capacity, in
  one call (powers the Keep totals column and the Big Picture dashboard). Each
  library partitions its bytes/items into `kept` (protected — anyone keeps it),
  `dontcare` (not protected + this user skipped), and `undecided` (the rest);
  `keptByMe*` is a sub-count of kept. Also returns `unwatched*` (items NOBODY on the
  server has watched — the Big Picture "never watched" reclaim metric) plus
  `unwatchedKeptBytes`/`unwatchedKeptByMeBytes`/`unwatchedDontcareBytes`/
  `unwatchedUndecidedBytes` (the never-watched bytes split by keep bucket, so the
  metric can be drawn as a subset of the composition bar — surfacing e.g. kept
  titles nobody has watched), `storage` totals, `mediaUsedBytes`, summed `totals`,
  `tautulli` (bool — whether watch surfaces should render), and — when Sonarr/Radarr
  is connected — `arr: true` + `qualityBreakdown` (`{byQuality[], notInArr}` → the
  Big Picture "By quality" table; its `reclaimableBytes` field shows in the UI as
  "Not kept"); and — when Seerr is connected — `seerr: true` + `markedForDelete:
  {titles, bytes}` (the Big Picture "OK to delete" KPI). Backed by `librarySummary` +
  `arrQualitySummary`/`unmatchedMediaSummary` + `markedForDeleteSummary`.
- `GET /api/about` → `{name, version, latest, updateAvailable, releaseUrl}` for the
  About panel (latest = newest GitHub release via `lib/version.ts`, cached ~6h;
  null when unknown/offline — never an error).
- `GET /api/openapi.json` — the OpenAPI spec (authored at repo-root
  `openapi.json`; keep it in sync when routes change). Rendered at `/api-docs`.
- `GET /api/stats?view=largest|reclaimable|unwatched|markedForDelete&offset=` — big
  picture + summary. `unwatched` = largest titles nobody has watched
  (`neverWatchedItems`; the "Never watched" drill-down, shown only when watch data
  is available — Tautulli for Plex, native for Jellyfin/Emby).
  `markedForDelete` = titles anyone marked "OK to delete", largest first,
  each with its marker name(s) + a `keptByAnyone` flag (`markedForDeleteItems`; the
  drill-down shown only when Seerr is connected — the one place marker identity is
  shown). Accepts a session user **or** the API key (`X-Api-Key`).
- `GET /api/requests` — current user's Seerr rating keys for badges, read from the
  `seerr_requests` cache (refreshed by the `requests` job, not live).
- `GET /api/image?path=&w=&h=` — proxies posters (token stays server-side); backend-aware
  (`path` = Plex relative thumb, or a Jellyfin/Emby item id → `/Items/{id}/Images/Primary`).
- `GET /api/health` — public liveness probe (used by the Docker healthcheck).
- Admin (require `is_admin`): `GET/PUT /api/admin/settings` (PUT accepts
  `storageMappings`, `managedSectionIds`, `appTitle`, `appUrl`, `apiKey`, `plexBaseUrl`,
  `jobSchedules`, `plexServer`, `tautulli`, `seerr`, `sonarrInstances`,
  `radarrInstances`, `maintainerr`, `archivePlaceholders`, `backupRetention`, `automationBridgeEnabled` — GET returns instances as `[{id,name,url,hasKey}]`, never their
  apiKeys; the automation `apiKey` IS returned so the UI can show a masked
  copy-able field, Servarr-style),
  `GET /api/admin/plex-servers`, `POST /api/admin/test-connection` (services
  `plex`/`jellyfin`/`emby`/`tautulli`/`seerr`/`sonarr`/`radarr`/`maintainerr`),
  `POST /api/admin/sync-libraries` (discover sections only, fast — backend-agnostic
  via `getBackend().listSections()`),
  `GET /api/admin/storage-check?path=`, `GET /api/admin/jobs` (status + recent runs)
  + `POST /api/admin/jobs {job}` (trigger one/`all`) — both also accept `X-Api-Key`,
  `GET /api/admin/maintainerr-preview` (admin session only; exact read-only hand-off
  plan with collection counters/history and per-title status/reason; `no-store`;
  `?snapshot=1` returns `{preview: ... | null}` from process memory without
  external reads, marked `snapshot:true` and never executable in the UI).
  Concurrent previews share only in-flight reads per configuration; snapshots
  are invalidated by approvals/runs and configuration changes. Detailed
  `diagnostics.collectionReads` counts requests and the five slowest collections.
  It also reports summed listingMs/metadataMs/memberMs (overlapping requests,
  not elapsed runtime), plus per-collection metadataMs/memberMs. Plex collection
  listings request includeOptionalElements=Label; absent labels still require
  validated live metadata. Collection concurrency defaults to eight, with runtime
  PLEX_COLLECTION_CONCURRENCY=4/6 comparison (only 4/6/8; others use 8). Diagnostics
  include concurrency/peakRequests and slowest.memberPath (no tokens). The
  server-provided key + /children path and fail-closed behavior are unchanged.
  Member pages use excludeElements/excludeFields serialization hints to omit
  unused media/display metadata; row IDs, totals, pagination and label reads
  remain unchanged. No cached membership or tag-derived shortcut is permitted.
  Execution and approvals always build fresh plans, never cached previews.
  `POST {action:'approve-mass'|'approve-readd', collectionId?, ratingKey?}` (server
  recomputes the block; no client-provided plan hash is trusted),
  `GET /api/admin/logs?level=&q=&limit=` (keyword search over message+source;
  limit ≤ 1000 for the .txt export) + `DELETE /api/admin/logs`,
  `GET /api/admin/cache` + `POST /api/admin/cache {target:images|requests|watch|arr}`
  (`arr` clears both `arr_items` + `arr_unmatched`),
  `GET /api/admin/health` (`{issues: HealthIssue[]}` — standing warnings from
  `lib/health.ts`; AppShell's ⚠ chip + the Jobs-tab Health card; each issue's
  `docSlug` → a README "Health checks" anchor),
  `GET /api/admin/backups` (list) + `POST {action:'create'|'restore', name?}` +
  `DELETE {name}` + `GET /api/admin/backups/download?name=` (backup names are
  strictly validated — `keeparr[-pre-restore]-YYYYMMDD-HHmmss[-n].db` only),
  `GET /api/admin/arr-health` (`{matched, unmatched[], missing, arrJob}` — Match
  health panel; `unmatched[]` = titles DOWNLOADED in *arr but not in Plex, with
  `sizeBytes`, largest-first),
  `GET/PUT /api/admin/users` (list + grant/revoke admin + enable/disable + the
  `openSignin` toggle; Owner can't be demoted or disabled),
  `POST /api/admin/users/import` (import the Plex shared-user list),
  `GET/POST/PUT/PATCH /api/admin/archive` (dashboard including observing automatic
  targets and nullable Unix-second due dates; mature-only preview/execute for
  automatic sources; manual episode restore/placeholder repair).
  Public-but-secret-authenticated integrations:
  `POST /api/webhooks/plex?token=` (native multipart `payload`, playback events only)
  and `POST /api/webhooks/sonarr?instance=&token=` (Download/ImportComplete cleanup).

## Settings keys (all via `lib/settings.ts`)

`media_server_type` (`'plex'|'jellyfin'|'emby'`; **defaults to `'plex'`** when unset, so
existing installs are unchanged — chosen once at first-run setup), `media_device_id`
(stable id for the Jellyfin/Emby MediaBrowser auth header). Per-backend connection keys
resolve through type-aware accessors (`getServerBaseUrl/Token/Name/Id`, `getOwnerId`,
`getAdminToken`, `isServerConfigured`): Plex keeps its historical names —
`plex_client_id`, `plex_owner_id`, `plex_admin_token`*, `plex_machine_id`,
`plex_base_url`, `plex_server_token`*, `plex_server_name`; Jellyfin/Emby use a uniform
scheme — `<type>_url`, `<type>_token`*, `<type>_admin_token`*, `<type>_server_id`,
`<type>_server_name`, `<type>_owner_id` (`<type>` = `jellyfin`|`emby`). `plex_sections` (json;
includes each section's `paths[]`; reused for all backends), `tautulli_url`, `tautulli_api_key`*,
`seerr_url`, `seerr_api_key`*, `sonarr_instances`*, `radarr_instances`* (json
arrays of `{id,name,url,apiKey}` — N instances each; the whole blob is encrypted),
`job_schedules` (json per job: `{type:'interval',minutes}`,
`{type:'daily',hour,minute}`, or `{type:'weekly',weekday,hour,minute}`; replaced
the legacy single `sync_interval_minutes`, which is no longer read),
`storage_mappings` (json `{sectionId,path}[]` — container paths for free-space
measurement), `managed_section_ids` (json; which libraries Keeparr tracks, empty =
all), `open_signin` (`'true'`/`'false'`), `api_key`* (automation), `app_title`,
`automation_bridge_enabled` (`'true'` only after explicit admin opt-in; defaults off),
`maintainerr_observation_days` (automatic rule delay, default 30, 1–365),
`maintainerr_movie_collection_ids` / `maintainerr_show_collection_ids` (JSON ID arrays;
legacy singular keys migrate on read and mirror the first target on write),
`maintainerr_safety_state` (internal JSON one-time mass-plan hash + per-collection/id
re-add approvals; cleared on Maintainerr config changes and dev reset),
`app_url` (Plex sign-in forwardUrl; overrides the `APP_URL` env var),
`backup_retention` (how many backup files to keep; default 14),
`archive_placeholder_enabled`, `archive_placeholder_root`, `archive_plex_root`,
`archive_placeholder_template`, `archive_automatic_restore`, `archive_plex_refresh`,
`archive_webhook_secret`* (integrated Plex-only placeholders; disabled by default),
`dev_storage_total` (demo-only synthetic capacity, set by the seed). `*` = encrypted
at rest.

**Local demo mode**: `npm run seed` (`lib/dev-seed.ts` + `scripts/seed.mts`) fills
`./data` with fake libraries; `KEEPARR_DEV_LOGIN=1` makes `middleware.ts` auto-mint a
dev session (no Plex/login). `KEEPARR_DEV_SERVER=jellyfin|emby npm run seed` configures
the demo as that backend (fake connection) instead of Plex, so the setup/login branch +
backend-aware UI are clickable offline (default = Plex). All inert/absent in production.

## Auth / access control

- **Backend is selectable** (`media_server_type`, default `'plex'`). The login page
  (`app/login/page.tsx` server component → `LoginClient`) reads the type and renders the
  right flow; a server-type chooser appears only on a brand-new install (no type chosen +
  no admin). `decideAccess` (`lib/login.ts`) is backend-agnostic — it only takes booleans.
- **Plex** — PIN OAuth: create pin → user authorizes at app.plex.tv → poll → token →
  identity (`/api/v2/user`) → `decideAccess`. Other users must appear in the server's
  shared-users list (`checkServerAccess`, parsing `plex.tv/api/users` via `parseSharedUsers`).
- **Jellyfin/Emby** — credential login (`/api/auth/login` → `authenticateByName`): a
  successful auth IS server access (no shared-user list). The first-run flow collects the
  server URL via `/api/auth/setup` (bootstrap-only) before login; the bootstrap admin's
  access token becomes the server read token.
- First-ever login = **bootstrap_admin** (claims admin, stores owner id + token; for Plex
  must then connect a server). Owner is always allowed.
- Admin is **binary** (`users.is_admin`). Shared users log in with `is_admin=0`;
  any admin can promote/revoke others from the Users screen via `setUserAdmin`
  (the explicit counterpart to `upsertUser`, whose `MAX(is_admin, …)` only raises).
  The Owner (`plex_owner_id`) can never be demoted. There are **no local accounts**
  — Plex login only, no self-registration.
- **Sign-in gate**: `open_signin` (default on) lets any shared-server user in. When
  off, `decideAccess` admits non-owners only if they're `userKnown && userEnabled`
  (use **Import users from Plex** to pre-create accounts, then toggle Enabled).
  `getSessionUser` returns null for a disabled non-owner, so blocking takes effect
  immediately. The Owner is always allowed/enabled.
- **Security posture** (audited July 2026, hardened for CA listing): all SQL is
  parameterized (`lib/queries.ts`), every `/api/admin/*` route calls `requireAdmin`,
  secrets are AES-GCM encrypted at rest (`lib/crypto.ts` `SECRET_KEYS`). Hardening in
  place: the image proxy **requires auth** (`requireUserOrApiKey` — middleware's
  `X-Api-Key` passthrough only DEFERS validation, so every `/api/` route must guard
  itself) and validates `path` against an SSRF allowlist (`lib/image-path.ts
  isSafeImagePath` — Plex must be `/library/…`, no `://`/`..`; JF/Emby an opaque id),
  clamps `w`/`h`, and only serves `image/*`; `/api/auth/login` (Jellyfin/Emby creds) is
  rate-limited per IP **and per-username + globally** so `X-Forwarded-For` rotation
  can't bypass it (`lib/rate-limit.ts`), and the Plex PIN create/poll endpoints are
  per-IP capped; `/api/auth/setup` rejects non-http(s) URLs before its pre-auth probe;
  session tokens carry a per-user `session_epoch` so "sign out all devices" /
  admin-disable revoke outstanding tokens; all outbound `fetch`es have a 15s timeout;
  the API-key and session-signature compares are constant-time (`safeEqual`);
  `errorResponse` 500 bodies are bare `{error:'internal_error'}` (the raw
  exception text is logged, never sent — it can leak paths/hosts) and a
  malformed JSON body returns 400 `invalid_json`, not a 500;
  `instrumentation.ts` **fails closed** (throws) on a production boot with a missing/
  default `SESSION_SECRET` and warns on a short one. The Docker image runs the app as a
  non-root `PUID:PGID` (root only chowns `/data`, then drops via `su-exec`), strips
  npm/yarn/corepack from the runtime stage, pins the base image by digest, and the
  production dependency audit is clean (`postcss` and `sharp` are pinned via
  `overrides`; CI/release gate on `npm audit --omit=dev --audit-level=high`).
  CI/release pin every
  GitHub Action to a commit SHA (Dependabot keeps them fresh). Baseline response headers
  set in `next.config.js` (`X-Frame-Options`, `X-Content-Type-Options`,
  `Referrer-Policy`, CSP `frame-ancestors 'self'`) — deliberately NO strict
  script/style CSP (would break the inline theme script + Scalar). Backup filenames
  are regex-validated (`isValidBackupName`); the image cache key is SHA-1-hashed before
  becoming a path. `KEEPARR_DEV_LOGIN` is the only auth bypass and is env-gated +
  `NODE_ENV`-guarded + inert in production (never set it in the image). Archive
  webhooks use a separate encrypted random secret, request-size limits, server/
  instance identity checks, and fail closed unless a Plex path exactly matches an
  `archive_episodes` manifest row. Placeholder filesystem operations reject path
  traversal, symlinks, collisions, and paths outside the configured archive root.
- **API key** (`api_key`): `requireAdminOrApiKey`/`requireUserOrApiKey` (`lib/auth.ts`)
  accept an `X-Api-Key` header as an alternative to a session (for `/api/admin/jobs`,
  `/api/stats`, and the separately enabled `/api/automation/releases`). `middleware.ts`
  lets `/api/` requests carrying that header past the
  edge session gate; the Node route validates the key.
- Server owner's account token (`plex_admin_token`) is used for shared-user
  checks + server discovery. The per-device server token (`plex_server_token`)
  is used for all PMS reads.

## External API notes (verified against Overseerr / python-plexapi / Tautulli)

- **Plex size on disk**: `MediaContainer.Metadata[].Media[].Part[].size` (bytes).
  Movies inline; series via `GET /library/metadata/{ratingKey}/allLeaves` summed
  over all episodes. Helpers: `sumPartSizes`, `sumLeafSizes`. `sumLeafSizes`
  dedupes by `Part.file`/`Part.id` so a **multi-episode file** (one file shared by
  several episode leaves — Plex reports the full size on each) is counted once,
  not once per episode.
- **Plex PIN**: `POST plex.tv/api/v2/pins?strong=true`, auth at
  `app.plex.tv/auth#?clientID=&code=&context[device][product]=`, poll
  `GET plex.tv/api/v2/pins/{id}` until `authToken`. Reuse a stable
  `X-Plex-Client-Identifier` (persisted as `plex_client_id`).
- **Jellyfin / Emby** (MediaBrowser API, verified against Seerr's `jellyfin.ts`): auth
  `POST /Users/AuthenticateByName {Username,Pw}` with the `MediaBrowser Client=…,
  Device=…, DeviceId=…, Version=…[, Token=…]` header (sent on both `Authorization` and
  `X-Emby-Authorization`; device id persisted as `media_device_id`) → `{AccessToken,
  User:{Id,Name,Policy.IsAdministrator}}`. Libraries `GET /Library/MediaFolders`
  (CollectionType movies→movie, tvshows→show). Items `GET /Items?Recursive=true&
  IncludeItemTypes=Movie|Series&ParentId=&fields=ProviderIds,MediaSources,DateCreated`
  (paged via StartIndex/Limit + TotalRecordCount). Series size = `GET
  /Items?ParentId={id}&Recursive=true&IncludeItemTypes=Episode&fields=MediaSources`,
  summing `MediaSources[].Size` deduped by `Path` (multi-episode files). ALL
  /Items reads page (watch history + episode reads too, via `fetchAllPages`) —
  a flat `Limit` silently truncates large sets. Size on disk =
  `MediaSources[].Size`; ids = `ProviderIds.{Tmdb,Tvdb}` → `guid_tmdb/guid_tvdb`; added =
  `DateCreated`; poster = `GET /Items/{id}/Images/Primary?fillWidth=&fillHeight=&api_key=`.
  Emby is the same API (only the auth-header version string differs). Unverified against a
  live server — built to the documented API + Seerr's client.
- **Tautulli**: `GET {url}/api/v2?apikey=&cmd=&out_type=json`; envelope
  `response.{result,message,data}`. `get_history` rows are at
  `response.data.data[]` (object); aggregate by `grandparent_rating_key`
  (episodes) / `rating_key` (movies).
- **Seerr**: base `/api/v1`, header `X-Api-Key`. Match the user to a Seerr user by
  email / plex / jellyfin username, then read `/user/{id}/requests`. Both `/user`
  and `/user/{id}/requests` are paged via `take`/`skip` (`seerrGetPaged`) — a
  single `take=200` drops users/requests past the first page. On Plex,
  `media.ratingKey` IS the rating key (direct join); on Jellyfin/Emby that isn't our
  item id, so we match the request's `media.tmdbId` (movies) / `tvdbId` (tv) to
  `media_items.guid_tmdb`/`guid_tvdb` via `ratingKeysByGuid`.
- **Sonarr/Radarr** (v3): base `{url}/api/v3`, header `X-Api-Key`. `GET /series`
  (`tvdbId`, `imdbId`, `monitored`, `status`, `qualityProfileId`, `statistics.sizeOnDisk`,
  `tags:number[]`) / `GET /movie` (`tmdbId`, `imdbId`, `monitored`, `status`, `sizeOnDisk`,
  `movieFile.quality.quality.name`, `tags:number[]`); resolve `tags`/profiles via
  `GET /tag` + `GET /qualityprofile`; `GET /system/status` for the Test button.
  Match `tvdbId→guid_tvdb` (shows) / `tmdbId→guid_tmdb` (movies), falling back to
  `imdbId→guid_imdb`. Series quality is the profile name (target); movie quality is the
  actual file quality.

A fuller source-verified reference is in the planning doc
`~/.claude/plans/alright-this-is-a-mighty-brooks-agent-*.md`.

## Conventions

- **Node.js 22 is the project runtime baseline.** `.nvmrc` is the source for
  GitHub Actions and nvm; `.node-version` supports fnm/asdf, and
  `package.json#engines` rejects accidental drift to another major. Use Node 22
  for dependency/lockfile updates because native `better-sqlite3` binaries are
  Node-major-specific. CI, releases, and the digest-pinned Docker image use the
  same major.
- **Theming is CSS-variable-driven**: every used color family (slate ladder,
  brand, app/rail/panel surfaces, status hues) resolves through `--c-*`
  variables (`tailwind.config.ts` → `rgb(var(--c-…) / <alpha-value>)`), with
  the palettes in `app/globals.css` — `:root`/`[data-theme='dark']` (canonical,
  stock Tailwind values), `[data-theme='light']` (inverted slate ladder), and
  `[data-cim='1']` (color-impaired remap of rose/emerald/red only). A new
  color+shade needs a variable in every theme block. `data-theme`/`data-cim`
  are stamped on `<html>` pre-paint by the inline script in `app/layout.tsx`
  (localStorage `keeparr.theme` = auto|light|dark, `keeparr.colorImpaired`);
  `components/ThemeMenu.tsx` (in the AppShell user menu) edits them live.
  Two NON-themed constants: `ink` (dark text on brand-amber buttons/badges)
  and `paper` (true white on saturated badges over posters) — use these, not
  `text-slate-900`/`text-white`, when the surface doesn't change with theme.
- Plex-amber accent (`brand` in `tailwind.config.ts`).
- **Toasts**: `components/Toaster.tsx` — `ToastProvider` mounts once in
  AppShell; `useToast()(msg, 'info'|'success'|'error')` anywhere below it
  (no-op fallback without a provider, so hooks stay test-safe). Used for
  silent-failure paths (keep/skip/delete revert, feed/library/search/stats load
  errors + a failed Keep batch, job/backup actions); settings panels keep their
  inline `msg` text (success shown only after `res.ok`).
- **Dates in lists**: use `formatRelativeTime(unixSec, locale)` from `lib/i18n.ts`
  as the visible text and `formatDate(unixSec, locale)` for the absolute hover
  `title`.
- `lib/clipboard.ts copyText()` for all copy-to-clipboard (has the
  plain-HTTP fallback).
- **PWA**: `app/manifest.ts` (dynamic, uses `getAppTitle()`); icons in
  `public/icons/` are generated from `app/icon.svg` by
  `npx tsx scripts/gen-icons.mts` (rerun only when the logo changes). The
  manifest + `/icons/` are public in `middleware.ts` (credential-less fetch).
- **Keyboard**: global keys live in AppShell (`?` overlay, `/` focuses
  `#global-search`); add new shortcuts there + list them in
  `components/ShortcutsOverlay.tsx`.
- Server components guard admin pages and pass to client components that fetch
  their own data.
- Optimistic UI for keep toggles (revert on failure; any in-flight
  keep/skip/delete blocks the other two — the states are mutually exclusive, so
  interleaved requests would desync UI from server).
- **List fetchers guard against stale responses** with a per-component `useRef`
  sequence counter: capture `++seq` at fetch start; once superseded, drop the
  response (including its toast and `setLoading(false)`). See LibraryBrowser /
  SearchResults / StatsView / KeepView / SearchBox — new fetchers follow suit.
- Refresh work is split into scheduled jobs (`lib/jobs.ts`): `recentlyAdded` (cheap,
  newest items only), `library` (full inventory + movie sizes + new-show sizing),
  `sizes` (expensive per-series `getAllLeaves` recompute), `watch` (Tautulli),
  `requests` (Seerr cache), `arr` (Sonarr/Radarr quality+tags cache), `maintainerr`
  (safe collection-membership hand-off, `lib/maintainerr.ts`), `backup`
  (db snapshot + retention prune, `lib/backup.ts`). Each is
  single-flight per `job_state`, fire-and-forget from `/api/admin/jobs`, auto-run by
  `lib/scheduler.ts` on its `job_schedules` entry (`isDue`: every N minutes/hours, daily
  at a local HH:MM, or weekly on a local weekday at HH:MM). Defaults in `config.ts` (`DEFAULT_JOB_SCHEDULES`): recentlyAdded
  5 min; library 03:00; watch 04:00; requests 05:00; sizes 06:00; arr 07:00;
  maintainerr 5 min; backup 08:00.
- **Releases + images (continuous delivery)**: every push to `main` ships one
  release via `.github/workflows/release.yml`: test (tsc + vitest + `next
  build`) → **version** → build (native amd64 only, no ARM build/QEMU) → publish
  `ghcr.io/CaptSonic/keeparr:{latest,X.Y.Z,X.Y}` + a GitHub release. The
  **version** job auto-increments the PATCH unless you bumped `package.json`
  yourself: if `v<package.json version>` is already a tag it bumps (patch by
  default; minor/major via the `workflow_dispatch` `bump` input), else it uses
  your version as-is (manual override). Any bump is written back to main as a
  `[skip ci]` commit; GITHUB_TOKEN commits don't retrigger, so no loop. So: to
  cut a normal release just push to main; for a minor/major, bump
  `package.json` in your commit (or run the workflow manually with a bump
  level). `ci.yml` only validates PRs now (no image). The update check compares
  `package.json` to the newest GitHub Release. Tests are NOT in
  the Dockerfile (hoisted to CI); the Dockerfile must copy `public/`
  explicitly (standalone output omits it). `docker-entrypoint.sh`
  auto-generates SESSION_SECRET into `$DATA_DIR/.session-secret` when the env
  var is unset (env wins; it runs BEFORE node so the Edge middleware sees the
  same process.env — never move this into app code, Edge can't read files).
  The entrypoint runs as **root** (no `USER` line in the Dockerfile) solely to
  `chown -R $PUID:$PGID $DATA_DIR` (default `1001:1001`, Unraid `99:100`) — fixing
  a fresh root-owned bind mount — then drops privileges via `su-exec` before
  exec'ing node; the chown happens AFTER secret generation so `.session-secret`
  is re-owned and stays readable post-drop. Shell scripts are forced LF via
  .gitattributes (CRLF breaks alpine sh).
  Unraid users install via the
  Community Applications template (github.com/drohack/unraid-templates,
  `keeparr.xml`) — keep its port/paths/vars in sync with the Dockerfile when
  they change.
- ROADMAP.md tracks the researched platform-feature tiers: Tiers 1 (health/
  update/backups/API docs, v0.2.0) and 2 (themes/toasts/logs/PWA/shortcuts,
  v0.3.0) are done; Tier 3 is deliberately parked — don't build those without
  the user asking.
