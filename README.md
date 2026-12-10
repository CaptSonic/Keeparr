# Maintainerr mass-change approval

Settings → Connections → Maintainerr includes **Require approval for mass changes**,
enabled by default. Disable it and save connections to let large reconciliations
run without an additional Control Center approval, including scheduled runs and
planned removals from Maintainerr collections. This is persistent, not a one-run
exception, and adding memberships can enable downstream Maintainerr actions.
Keeps, rating/watch/collection safeguards, re-add approval and uncertain-write
stops remain active. This option does not fix API timeouts or retry ambiguous writes.
Re-enable it after the initial hand-off if you want future large changes reviewed.

# Optional IMDb/TMDB movie protection

Settings → Connections → Maintainerr includes separate opt-in IMDb and TMDB
protection. Both sources default to disabled. Suggested thresholds are prefilled:
IMDb ≥ 8.0 with ≥ 10,000 votes; TMDB ≥ 8.0 with ≥ 1,000 votes. Either enabled
source meeting both thresholds protects a movie from automatic hand-off.
Ratings are read from Radarr during the Sonarr/Radarr job; no IMDb/TMDB API keys,
user Keeps, or Radarr tags are created.

A highly rated movie also protects the other movies in its real Plex collections,
including protection propagated through overlapping collections. Maintainerr
destination queues and the existing excluded collection types remain excluded.
The Control Center distinguishes rating protection from Keeps and lists the
protecting movie, source, score, votes, and Radarr retrieval date in collection details.
The retrieval date is not the provider's rating-update date.

Ratings are cached separately per Radarr instance. Any configured instance can
confirm protection; score and votes are never mixed across instances. A failed
refresh or missing/malformed rating retains the last valid value without expiry.
A valid newer pair replaces it, even if below the protection thresholds. A
successful full instance read that no longer contains a movie removes that
instance's cached ratings for it. Removed instances do not contribute protection.
Before the first successful rating sync, an unknown score grants no rating protection.

As with existing collection protection, an explicit manual release bypasses rating
protection for that title only, subject to the existing watch-age checks. A real
user Keep always wins. Disabling rating protection does not create a release;
normal rules and safeguards still apply.

# Maintainerr: Sonarr → Sonarr4k follow-up deletion

Follow-up cleanup rechecks its durable authorization immediately before deletion,
and uses a fresh TVDB-filtered source-library read for that final check rather
than downloading the full source inventory again. Initial source and target
inventories remain full reads; failed or malformed filtered responses block
deletion and retain pending work for retry. It
continues other series after individual failures, and logs confirmed deletions or
retryable failures without raw connector errors. Confirmed target cache rows are
removed immediately; the regular refresh runs afterwards. Maintainerr job status
polling is sequential and cancellable. A lost connection invalidates the displayed
plan and asks for a refresh; it does not imply the server job has stopped.

The Maintainerr Control Center distinguishes **Collection protected** from
**Keep blocked**. Hover over a collection-protected status to see the protecting
movies (title/year) and their reasons, including causes in overlapping collections.
Unknown members are identified by media ID rather than an invented title.
This is display-only; existing Keep, watch-age and collection safeguards remain unchanged.

In **Settings → Connections → Sonarr**, select the normal Sonarr instance as the
**Maintainerr follow-up deletion: source instance** on the **Sonarr4k target**.
Leave the normal Sonarr instance disabled. This is opt-in and deletes both the
target series entry **and its files** through Sonarr's API.

Keeparr records new acknowledged/recovered Maintainerr hand-offs durably. During
the Sonarr/Radarr job it matches by TVDB ID, requires that the source previously
contained the series and now reports it absent, then deletes the corresponding
target. Unreachable/malformed source responses never authorize deletion. Keeps
(including other Plex entries with the same TVDB ID) veto cleanup; revoked
hand-offs cancel it. Pending work survives Plex removal and restarts; failed
deletions are retried after fresh reads. Changed instance URLs invalidate old work.
Existing historical hand-offs are not retroactively authorized: configure this
before handing a series to Maintainerr. No title-based or reverse deletion occurs.

# Keeparr

### Sync and hand-off progress

**Settings → Jobs & Cache** displays live progress for full library scans and
watch-history imports. Library scans identify the active library and series-check
phase; Tracearr/Tautulli imports show pages and loaded entries. Percentages apply
only to the current phase when its total is known, not to an estimated runtime.

The **Maintainerr Control Center** also shows progress for entire and selected
hand-offs. Counts advance only after a successful batch response and durable
local bookkeeping. Failed or interrupted work retains the last acknowledged count;
an ambiguous timed-out request is not counted as successful. Existing journal
recovery and all safety gates remain unchanged.

A full library scan hides movies without available files and series without any
available episodes. An unexpectedly empty library is independently checked against
its cached titles before removals are accepted. Errors do not mean deletion.
Keeps and other decisions are retained, and returning titles become visible again.
The incremental recently-added scan does not resurrect unverified/empty series.
This checks the media server's reported availability, not direct filesystem access.

### Plex watch history: Tautulli or Tracearr

In **Settings → Connections**, choose **Tautulli** (the default for existing
installations) or **Tracearr** as the active watch-data source. For Tracearr:

1. Enter the Tracearr base URL and public API key. Public API **v2** is required;
   older responses without Plex media/account identity are not imported.
2. Click **Test / load Plex servers** and select exactly the Plex server connected
   to this Keeparr installation. Tracearr can monitor multiple servers, but Keeparr
   still manages **one media server per installation**. Selecting the matching server
   is an administrator responsibility; the public API does not expose the Plex
   machine identifier needed to verify this mapping automatically.
3. Save, then refresh watch history before reviewing any hand-off or archive plan.

History is fetched across all cursor pages, maps server-local accounts to Plex
user IDs, and rolls episode plays up to their series. Only the selected server is
used. Live sessions (including paused playback) protect entire movies/series.
Unavailable/historical servers, malformed responses, unmappable users and incomplete
pagination fail closed; no partial history replaces the cache and no automatic
fallback to Tautulli occurs. A changed provider, credential, or Tracearr server
invalidates cached watch readiness until a successful refresh. API keys are encrypted
at rest and are not returned by the settings API. Jellyfin/Emby keep native history.

The connection test checks API v2 server discovery; the first history refresh and
live preview also validate the required identity fields. Tracearr's own retained
history determines historical coverage; Keeparr cannot recover data Tracearr never
recorded or already pruned. Live checks remain planning-time protection, not an
atomic interlock with downstream deletion.

### Maintainerr: interrupted hand-offs and ownership recovery

Membership writes use sequential batches of at most five titles. Before each
request, Keeparr persists the exact collection/title/action and plan hash in an
instance-scoped SQLite journal. Confirmed batches save ownership and audit events
transactionally. After errors and on the next run, a fresh membership read can
confirm journaled additions/removals without sending the same request again.
After a request timeout, the same run continues to the next batch only if that
read confirms every pending change. Recovered changes are counted once and logged
as recovered, not duplicated as ordinary additions/removals. Other request errors
still stop the run even when their writes can be recovered.
Previews remain read-only. Unconfirmed outcomes stop execution rather than
blindly retrying; pending counts are shown in the Control Center. A changed
Maintainerr URL is blocked while ownership or pending writes remain.

For older timeouts without journal evidence, existing remote members are **not
automatically claimed**. “Manual” means *without Keeparr ownership evidence*, not
necessarily that somebody manually added the title. In the admin Maintainerr
Control Center:

1. Refresh the live preview and select only known affected existing members.
2. Use **Adopt selected existing members** and explicitly confirm the selection.
3. Review the freshly rebuilt preview, approve a mass-change stop if needed, then
   run the hand-off job. Adoption itself makes no remote membership writes.

Keeps, recent watches, live playback, inventory checks and normal eligibility
still apply to adopted/recovered ownership. Protected members may therefore be
scheduled for withdrawal from the Maintainerr collection, not file deletion.
Unselected foreign members stay untouched. Do not remove everything and repeat
the bulk add. A journaled request whose target state never becomes visible remains
blocked for operator investigation; absence alone does not prove a delayed add
cannot still complete. No automatic cancellation or unsafe force-retry is offered.
Playback checks remain planning-time protection, not an atomic interlock with
Maintainerr deletion. Do not run multiple Keeparr processes against one database.

A self-hosted web app that makes it dead-simple for a household to decide **what
media to keep** — and to find what can be safely deleted to reclaim disk space.

Pick your media server — **Plex, Jellyfin, or Emby** — and users log in with that
server's account (Plex via Overseerr-style PIN OAuth; Jellyfin/Emby via username +
password). Keeparr reads whatever libraries you have, along with each series'/movie's
**total size on disk**, and shows simple poster cards. Tap the things worth
keeping; keeps are **per-user but protective** — an item is kept (safe) if
**anyone** keeps it, and you can only remove your own keep. Keep and "don't
care" are mutually exclusive per person. Everything nobody keeps shows up in a
**Reclaimable** report, largest first. **Smart Reclaim** turns the same safe set
into an explainable priority queue using size, requester sign-off, watch age, and
optional Sonarr/Radarr signals.

Keeparr is report-only by default. Admins can explicitly enable and approve the
Sonarr archive workflow; only that reviewed workflow removes real episode files
(through Sonarr), while Keeparr directly creates/removes only its own manifested
Plex placeholder files.

> [!IMPORTANT]
> This repository is a maintained fork. The original source repository is
> **[drohack/Keeparr](https://github.com/drohack/Keeparr)**.

> [!NOTE]
> **Plex is the maturely-tested backend.** Jellyfin and Emby support is built to
> their documented APIs (and mirrors Seerr's client) but has **not yet been verified
> against a live Jellyfin/Emby server** — treat it as beta and please report issues.
> Existing Plex installs are unaffected: the backend defaults to Plex and upgrading
> requires no reconfiguration.

## Features

- **Choose your media server** — at first-run setup you pick **Plex, Jellyfin, or
  Emby**; Keeparr targets one server (like Seerr's `mediaServerType`). Plex uses PIN
  OAuth (only accounts with access to your server can get in); Jellyfin/Emby use a
  username/password login against your server. The first user to log in becomes the
  **Owner** (admin). No local accounts, no sign-up — everyone uses their media-server
  account. Existing Plex installs upgrade with no reconfiguration (the type defaults
  to Plex).
- **Admins & access control** — the Owner can promote any Plex user to admin
  (and revoke it). Only admins see/change Settings, connections, and users. Turn
  off **Open sign-in** to admit only accounts you've enabled, and **Import users
  from Plex** to pre-enable people before their first login. The Owner can't be
  demoted or disabled, so you can't get locked out.
- **Choose which libraries** Keeparr tracks — untick any Plex library in Settings
  to exclude it (default: all).
- **Custom title** — rename the app (nav bar + browser tab) in Settings.
- **Deutsch or English** — Keeparr detects the browser language (`de*` selects
  German, everything else English) and offers a language switcher on both the login
  screen and in the signed-in user menu. Before login the choice is remembered in
  `localStorage` (`keeparr.locale`); after login it is stored per account and takes
  precedence on every device. Dates, relative times, numbers, and byte sizes follow
  the selected locale.
- **API key** — generate a key in Settings and send it as `X-Api-Key` to read the
  stats/reclaimable report or trigger refresh jobs from scripts (no login needed).
- **Keep loop** — the home page shows a screen-filling batch of your own Seerr
  requests that nobody has kept yet, weighted toward the big series (with a few
  movies seeded when available).
  Tap to keep, then **"Next →"** marks everything you didn't keep as "you don't
  care" (per-user) and rolls a fresh set. Switch the feed to any of **your Plex
  libraries** (or **Largest**) — your choice is remembered. Designed for a
  30-second visit.
- **Storage at a glance** — the Keep page's side column shows a disk gauge (free
  space + % full, the empty part *is* your free space), a **by-library donut**
  (share of the whole), per-library kept/don't-care/undecided bars, and your own
  review progress. Free space is read straight off the disk — requires mounting
  your media share read-only and mapping libraries to their paths in Settings
  (Plex's API doesn't expose free space).
- **Search** — typeahead in the nav previews the closest matches as you type;
  Enter opens a results page (ranked best-first, infinite scroll). Already-kept
  titles show greyed/marked, and your own "don't care" choices are flagged.
- **Library browse/search** — your Plex libraries in the sidebar (each with its
  total size), **multi-select several at once** to compare across them (e.g. all
  your series libraries to see the biggest), sort by size / title / release year /
  recently added in either direction, a combinable **Status** filter — a checkbox
  dropdown whose buckets (**Kept by you**, **Kept by others**, **I don't care**,
  **Undecided**, and — when Seerr is connected — **OK to delete (by you)** / **(by
  anyone)**) are OR'd together, so you can view several states at once; it defaults
  to **Undecided** (hiding what you've already decided on) and checking nothing
  shows everything — and — when
  **watch data is available** (Tautulli for Plex; native for Jellyfin/Emby) — a
  **Watched** filter: watched / not watched **by
  you**, **not watched by anyone** (server-wide), watched in the last 30·60·90 days,
  or not watched in 90+ days (great paired with size sort to surface the biggest
  stuff nobody's touched). Plus **requested by me** in Seerr. Switch between a
  **Grid** (poster) and a **List** (dense table) view — your choice is remembered.
  Search always shows everything.
- **Keep / I don't care** — a per-card choice (nothing / keep / I don't care).
  Keeps are per-user but protective: an item stays safe while anyone keeps it, and
  you only remove your own keep. Marking "I don't care" clears your keep (and
  vice-versa) and greys the card.
- **Why?** — cards and list rows offer an on-demand, read-only explanation of
  current household Keep protection, without exposing other users' identities.
  Admins also see matching rows from the last saved Maintainerr preview, explicitly
  marked as historical and never as current approval. Opening the explanation does
  not start a Plex scan. Missing previews or absent rows do not imply eligibility;
  execution always rebuilds a fresh live plan. Archive decisions are not shown yet.
- **Smart Reclaim** — a ranked, transparent action list containing **only titles
  nobody keeps**. Every suggestion shows its deterministic score and point reasons:
  size (5–30), any requester's **OK to delete** (+30), never/stale watched (+5–25),
  finished/released Sonarr or Radarr status (+10), and a material media-server vs
  *arr size mismatch (+5). Missing watch or *arr data is neutral; watch scoring stays
  off until a watch refresh succeeds. Filter to all, medium (45+), or strong (70+)
  candidates. **Protect / Keep** removes a title immediately; Keeparr still performs
  no deletion or external mutation.
- **Automatic Maintainerr watch rules** — in addition to explicit requester
  **OK to delete** marks and closed-campaign releases, Keeparr can stage an
  unprotected title for Maintainerr when either (a) at least one known Seerr
  requester has not watched it for 180 days by default (including never), or (b) nobody has
  watched it for 540 days by default (including never). Both rules can be enabled/disabled
  and their inactivity thresholds changed independently for movies and shows under
  **Settings → Connections → Maintainerr** (1–3650 days). These are not Smart Reclaim score
  points. Keeparr persistently observes each matching rule first (30 days by
  default, configurable separately for movies and shows from 1–365 days) and only then adds the title to Maintainerr,
  so Maintainerr's own short delete-after period does not start at first detection.
  Running Sonarr series go to the reviewed archive workflow instead of full-title
  removal; the archive dashboard shows their observation status and due date.
  Each rule has an independent clock; a Keep or a watch that breaks a rule resets
  that clock. Any household Keep always vetoes tracking/hand-off and withdraws a
  Keeparr-owned membership. Untrusted watch data never starts or advances the
  observation period. Explicit releases keep their existing immediate hand-off
  path (subject to the configured server-wide watch-age gate). Changing a media kind's
  automatic rules restarts its observation clocks and clears pending one-time approvals.
- **Cleanup Campaigns** — admins turn the current Smart Reclaim result into a
  household plan with a reclaim target, review deadline, grace period, and minimum
  score. Creation freezes every matching candidate's title, size, score, reasons,
  and rank; later library refreshes do not rewrite that snapshot. Signed-in household
  members can add or undo a **release review** until the deadline, or use the normal
  **Protect / Keep** action. One release review is enough to count an unprotected title
  as released, but **any keep always wins** — even after review or campaign closure —
  so released/protected totals and the admin CSV reflect the current safety state.
  Admins can close only after deadline + grace period. Campaigns report planned,
  reviewed, released, and protected titles/bytes and never execute deletion.
- **Optional automation bridge** — an admin can explicitly enable a read-only
  JSON hand-off under **Settings → General → API access**. `GET
  /api/automation/releases` returns one current record per released title from a
  **closed** campaign, including stable TMDB/TVDB/IMDb ids when available. Active
  campaigns, pending titles, removed media, and anything currently kept by anyone
  are excluded. The response is recalculated on every request (`no-store`), so a
  later keep removes the title immediately. This is report-only: Keeparr sends no
  webhook and never labels, deletes, or otherwise mutates an external system.
- **OK to delete** (needs Seerr) — the person who originally **requested** a title
  can sign off on it ("I'm done with it"). The button only appears on titles *you*
  requested, in Browse and the keep loop. It's a fourth, mutually-exclusive state
  (keep / I don't care / OK to delete) and, like the others, never deletes anything
  — it just **doesn't** override someone else's keep, so a released title that
  someone still keeps stays protected (and is flagged "still kept"). It shows on
  **Big Picture** with **who** released it, and Browse can filter to what you
  released or to everything anyone released (the by-anyone view doesn't reveal who).
- **Big Picture** — a dashboard: one honest disk bar (kept by you / kept by others
  / I don't care / undecided, with free as the empty remainder), your review
  progress, a "where your space goes" donut, and per-library breakdown cards with
  bars sized proportional to each library. The charts are interactive (hover to
  highlight a segment + see its size/share). When **Tautulli is connected** it also
  surfaces **"never watched by anyone"** — a headline stat, brackets above the disk
  bar and each library card marking the never-watched slice *within* each keep
  segment (so you can spot *kept* titles nobody has watched), and a dedicated
  drill-down tab (largest never-watched titles) — the strongest reclaim signal. Plus the other drill-down tables: largest titles on
  disk, and what's not kept by anyone (largest first, running total). When **Seerr
  is connected** it also adds an **"OK to delete"** headline stat and a drill-down
  listing the titles requesters have released, largest first, with **who** released
  each (and a "still kept" flag where someone else's keep still protects it).
- **Size on disk** — series totals are summed across every episode; movies across
  all parts/versions. Shown as `x.xx GB` per card; aggregates auto-switch to TB.
- **Scheduled refresh jobs** — admins set a schedule (every N minutes, daily, or
  weekly at a set time) per job and run any on demand from **Settings → Jobs &
  Cache**: *Recently added scan* (cheap, every 5 min), *Full library scan* (daily
  3 AM), *Watch history* (4 AM), *Requests* (5 AM), *Library size* (the expensive
  per-show recompute, daily 6 AM), *Sonarr / Radarr* (7 AM), and *Backup* (8 AM).
  Clear the poster / Seerr / watch caches from the same page, and view app events
  under **Settings → Logs**. A **Recent activity** list shows the last runs + errors.
- **Data freshness** — admins see the last attempt start and last fully completed
  refresh for library inventory, watch history, and Sonarr/Radarr under **Jobs &
  Cache** and in the **Why?** dialog. These timestamps are source-specific and
  independent of the pruned job history. Partial refreshes and failures preserve
  the previous complete-success time; changed sources and cleared caches do not
  inherit a current success. Existing installs show unknown until the next recorded
  refresh. Watch-cache trust is shown separately: timestamps never grant approval
  or change reconciliation rules. A full library refresh does not mean series sizes
  were recomputed (that remains the separate size job).
- **Coordinated background jobs** — scheduled and manual jobs share a resource-aware
  queue. Library scans and Maintainerr hand-offs wait for competing refreshes;
  recently-added, size and watch jobs share the media-server slot. Sonarr/Radarr
  and Seerr can run alongside media reads when no earlier scan/hand-off is waiting.
  Online backups remain independent. Run-all submits inventory before dependent
  refreshes and hand-off last among data jobs. Queued jobs are visible and repeated
  starts are deduplicated. Queue contents are process-local: after a restart,
  interrupted queued/running jobs are marked failed, not automatically replayed;
  scheduled jobs become eligible again normally and manual jobs can be resubmitted.
  Interactive previews and other direct actions are outside this background queue;
  execution still performs all existing live safety checks.
- **Sonarr / Radarr** (optional) — connect any number of Sonarr and Radarr instances
  to enrich **Browse**: each title gains its **quality** (movie file quality / series
  quality profile), **tags** (Anime, Bounty, whatever you use), and monitoring/status.
  Browse's **List** view shows them as columns (with a poster + click-to-sort
  headers) and adds **multi-select** source / tag / quality / **status** (ended vs
  continuing) / monitored filters, an **in / not-in-*arr** filter, and a **size
  mismatch** flag (when Plex's size and *arr's diverge — a likely partial/broken
  file) — the quality picker groups values by resolution (tick `1080p` to grab every
  1080p variant). Sort by size to find the biggest, highest-quality titles to
  downgrade; Grid view shows a small quality badge. **Big Picture** gains a **By
  quality** table (how much 2160p/1080p/… is on disk, not kept, and never watched),
  and **Settings → Match health** shows how many matched, the titles that are
  **downloaded in *arr but not in Plex** (largest-first with sizes + a total — media on
  disk Plex can't see, so you can rescan/fix it), and a count of Plex items missing a
  tmdb/tvdb id (so you can fix them). Report-only; Keeparr never changes
  anything in *arr. Titles match on stable tvdb/tmdb ids; unmatched titles are fine
  to leave. All of this stays hidden until you connect an instance.
- **Integrated Plex episode archive** (optional) — after a requester releases a
  series for `archive_existing`, or an automatic rule matures for a running Sonarr
  series, an admin previews and revalidates the exact Sonarr
  file/episode plan. Keeparr stages a copy of an administrator-provided playable
  media file, removes the real files through Sonarr, publishes one Plex-only
  placeholder per physical episode file, and stores a durable SQLite manifest.
  Playing that placeholder in Plex (Plex Pass webhooks required) or pressing
  **Restore** in Settings queues an exact Sonarr `EpisodeSearch`; the Sonarr import
  webhook removes only the manifested placeholder after the real episode group is
  present again. Multi-episode files are always archived/restored as one group.
- **Watch history** — powers the Browse **Watched** filter, a small "watched" badge on
  cards, and the Big Picture **never watched by anyone** reclaim metric. On **Plex** this
  needs **Tautulli** (optional connector); on **Jellyfin/Emby** it comes natively from the
  server's own play data — no extra setup. All watch surfaces stay hidden when no watch
  source is available, so there's no dead UI.
- **Seerr/Overseerr** (optional) — badges titles you requested, and unlocks **"OK to
  delete"** so the original requester can release a title they're done with (see
  above). Cached locally and refreshed by the *Requests* job (so badges/requests
  reflect the last refresh, not live).
- **Self-hosting niceties** — standing [health checks](#health-checks) with fix-it
  links (⚠ chip in the top bar for admins), an update notice when a new release is
  out, scheduled [database backups](#backups) with one-click restore, an
  [API](#api) with interactive docs at `/api-docs`, first-class
  [reverse-proxy](#reverse-proxy) support, and **zero telemetry**.
- **UI polish** — **Auto / Light / Dark theme** plus a **color-impaired mode**
  (both per-user, in the avatar menu — no admin needed), toast feedback when an
  action fails or a backup finishes, relative timestamps with the exact time on
  hover, a searchable **Logs** viewer (level + keyword filters, auto-refresh with
  pause, copy-a-line, download as .txt), **installable as an app** (PWA manifest
  with Keep / Browse / Big Picture shortcuts), and press <kbd>?</kbd> anywhere for
  the keyboard-shortcuts cheat sheet (<kbd>/</kbd> jumps to search).

## Tech stack

| Layer     | Choice                                  |
| --------- | --------------------------------------- |
| Framework | Next.js 15 (App Router) + React 19 + TS |
| Storage   | SQLite via `better-sqlite3` (WAL)       |
| Styling   | Tailwind CSS                            |
| Tests     | Vitest (real in-memory SQLite, no mocks)|
| Deploy    | Single Docker container (Alpine)        |

## Local development

Use **Node.js 22 LTS**, the same major version used by CI, releases, and the
Docker image. Version managers can read `.nvmrc` (nvm) or `.node-version`
(fnm/asdf); for example, run `nvm use` before installing dependencies.

```bash
npm ci
cp .env.example .env        # set SESSION_SECRET
npm run dev                 # http://localhost:3000
```

Using another Node major can make native dependencies such as `better-sqlite3`
fall back to a local C/C++ build when no matching prebuilt binary exists. Switch
to Node 22 instead of requiring a platform compiler for the normal dev setup.

The SQLite db lives at `./data/keeparr.db` locally (gitignored).

First run: a setup step asks which media server you use — **Plex, Jellyfin, or Emby**.
Plex → sign in with Plex, then **Settings → Connections** → Discover & connect your
server (or host/port/SSL manually). Jellyfin/Emby → enter your server URL, then sign in
with a server account (the first user becomes the Owner/admin). Then optionally add
Seerr and any number of Sonarr/Radarr instances (and Tautulli, for Plex watch history —
Jellyfin/Emby report watch data natively) → on the **Connections** page pick which
libraries to track and map each to its on-disk path (for the free-space header) → in
**Settings → Jobs & Cache** hit **Run all now** (or run individual jobs).

## Local demo data (no Plex)

Want to click through the app without a Plex server? Load fake data and turn on
the dev auto-login:

```bash
npm run seed                       # fills ./data with ~100 movies / TV / anime
KEEPARR_DEV_LOGIN=1 npm run dev    # auto-logged-in at http://localhost:3000

# To click through the app as a Jellyfin (or Emby) backend instead of Plex:
KEEPARR_DEV_SERVER=jellyfin npm run seed
KEEPARR_DEV_LOGIN=1 npm run dev
```

- Posters are blank (no Plex to proxy), but everything else works — keep, "don't
  care", search, browse, sizes, library filters, the storage header (~75% full).
- Data lives only in `./data` (gitignored) and **persists** across restarts, so your
  toggles survive. `npm run seed -- --reset` wipes and reloads; or delete `./data`.
- **`KEEPARR_DEV_LOGIN` must never be set in production** — it bypasses login. Unset,
  it has no effect and the normal Plex login gate applies.

## Tests & build

```bash
npm test          # vitest
npm run build     # production build
npm run verify    # test + build (the same checks CI runs before publishing an image)
```

## Install

Prebuilt **AMD64/x86-64-only** images are published to
**`ghcr.io/<your-github-user-or-org>/keeparr`** on every push to `main`: `latest`
(the stable channel) plus immutable version tags (`0.3`, `0.3.6`, …). In the
upstream repository this is `ghcr.io/drohack/keeparr`; in a fork the release
workflow publishes automatically to `ghcr.io/<owner>/keeparr`.

### Unraid — Community Applications (recommended)

The easiest way to run Keeparr. Open **Apps** (Community Applications), search
**Keeparr**, and Install — or browse the listing at
[ca.unraid.net/apps/keeparr](https://ca.unraid.net/apps/keeparr). Pick a WebUI
port and an appdata path, hit Apply, and you're done; there are no required
secrets (see Notes below). Updates appear in the **Docker** tab like any other
container — pair with the *CA Auto Update Applications* plugin for hands-off
updates.

### Docker (AMD64/x86-64 host)

Not on Unraid? Run the same published image directly:

```bash
docker run -d --name keeparr \
  -p 8767:3000 \
  -v /path/to/appdata/keeparr:/data \
  -v /path/to/plex-archive:/archive \
  ghcr.io/CaptSonic/keeparr:latest
```

…or with the repo's `docker-compose.yml`:

```bash
docker compose up -d                          # pulls ghcr.io/${GHCR_NAMESPACE:-CaptSonic}/keeparr:latest
docker compose pull && docker compose up -d   # to update
```

### Integrated Plex archive setup (optional)

1. Mount a dedicated host archive directory writable at `/archive` in Keeparr.
   Mount that same host directory into Plex and add it as a second folder of the
   existing TV library. **Do not mount it into Sonarr and never configure it as a
   Sonarr root folder.**
2. Keeparr includes the playable placeholder video
   `/placeholder/plex_platzhalter_comic.mp4` in the Docker image and selects it by
   default. To use another video, mount it read-only and enter its absolute
   container path as the placeholder template. Keeparr copies the selected file;
   FFmpeg is not required.
3. In **Settings → Archive**, configure `/archive` and the path Plex sees for that
   same directory, verify the prefilled placeholder template, then enable
   placeholders.
4. Add the displayed Plex webhook URL in Plex. Plex webhooks require Plex Pass.
5. In each Sonarr instance add the displayed Sonarr webhook URL, replacing
   `<INSTANCE_ID>` with that instance's Keeparr ID. Enable **On Import/Download**
   and retain the secret query parameter.

The first attempted playback starts the download but cannot seamlessly switch the
already-running player to a file that does not exist yet. Retry playback after the
Sonarr import finishes and Plex has rescanned the library.

### Publishing from your fork to GHCR

This repository's release workflow already publishes the image to:

- `ghcr.io/${GITHUB_REPOSITORY}`

That means if you push this fork to your own GitHub repository and enable
GitHub Actions + Packages permissions, publishing automatically targets **your**
package namespace.

For example:

- upstream publishes to `ghcr.io/drohack/keeparr`
- a fork under `exampleuser/Keeparr` would publish to `ghcr.io/exampleuser/keeparr`

Requirements:

1. your default branch is `main`
2. GitHub Actions are enabled in the fork
3. the workflow has permission to write packages (already declared in
   `.github/workflows/release.yml`)

Typical flow:

```bash
git push origin main
```

Then GitHub Actions will:

- run tests
- build the multi-arch image (`linux/amd64`, `linux/arm64`)
- publish `latest` and version tags to GHCR
- create a GitHub release

If you want to trigger a release manually, you can also run the **Release**
workflow via **Actions** in GitHub.

### Build from source

To build the image yourself — for development, or a platform the published
image doesn't cover — clone the repo and build with the bundled Dockerfile
(`docker-compose.yml` has a commented `build: .` line for exactly this):

```bash
git clone https://github.com/drohack/Keeparr.git && cd Keeparr
docker build -t keeparr:local .
docker run -d --name keeparr -p 8767:3000 -v "$PWD/data:/data" keeparr:local
```

For iterating on the code without Docker, see
[Local development](#local-development).

Notes for every install method:

- **Secrets are auto-generated.** On first start the container creates a
  session secret and stores it at `/data/.session-secret` — it signs logins
  AND encrypts the stored media-server / Tautulli / Seerr / *arr tokens at
  rest, and it travels with your appdata. Set the `SESSION_SECRET` env var
  only if you want to manage it yourself, and **never change it once in
  use** (stored tokens would need re-entering). If you do set it, use a
  **high-entropy** value — `openssl rand -hex 32`. A weak secret is dangerous
  (it derives the encryption key too); in production Keeparr refuses to boot on
  the insecure default and warns on a secret under 32 characters.
- Persist `/data` (the SQLite database + poster cache + backups + secret).
- **File ownership (`PUID`/`PGID`).** The container starts as root only to fix
  ownership of the `/data` mount, then drops to `PUID:PGID` (default `1001:1001`)
  before running the app. On Unraid set `PUID=99` and `PGID=100` (`nobody:users`)
  to match your appdata; the Community Applications template exposes both. If you
  hit a permission error on a pre-existing `/data`, set these to the owner of that
  directory.
- **Complete first-run setup on a trusted network.** The first account to sign in
  becomes the admin/owner, so choose your server and log in as admin *before*
  exposing Keeparr to the internet.
- **Integration connections:** Enter the final HTTP(S) URL rather than a URL
  that redirects. To restrict connector requests (including the first-run
  Jellyfin/Emby probe), set `INTEGRATION_ALLOWED_ORIGINS` to a comma-separated
  list of exact origins, including the scheme and non-default port. Include
  `https://plex.tv` and `https://api.github.com` if using Plex sign-in and the
  update check. Use trusted hostnames and network egress controls when needed;
  without the list, configurable LAN/Docker destinations remain available.
- **Archive paths:** Archive settings may only select locations inside
  `/archive` and `/placeholder` by default. For custom mount locations set
  `ARCHIVE_ALLOWED_ROOT` and `ARCHIVE_TEMPLATE_ROOT` on the server before
  saving those settings. Keep the staging and published paths on the same
  filesystem with hard-link support and do not give other apps write access.
- **After upgrading:** Run a Watch sync once before relying on watch-data-based
  cleanup decisions. The new keyed fingerprint invalidates the old watch cache's
  freshness marker; no configured credentials need to be re-entered.
- For the free-space header, mount media share(s) **read-only** (e.g.
  `/mnt/user/Movies:/media/movies:ro`) and map each library to its container
  path under **Settings → Connections**. Optional.
- Optional `APP_URL` sets the Plex auth `forwardUrl` for redirect-style logins.
- **Plain HTTP vs HTTPS:** the session cookie is only marked `Secure` when the
  request arrives over HTTPS (via `x-forwarded-proto` from a TLS reverse
  proxy), so plain-HTTP LAN access works fine.
- **Sessions** last 30 days. Normal **Log out** clears the current device; if you
  suspect a session was stolen, use **Sign out all devices** in the user menu — it
  invalidates every outstanding token for your account immediately.

**Migrating from a source-built deploy** (the old `docker compose up --build`
flow): stop the old container, copy its `data/` directory to the new `/data`
mount location (e.g. `/mnt/user/appdata/keeparr`), and carry the secret over —
either keep setting `SESSION_SECRET` to the **same value** from your old
`.env`, or write that value into `<appdata>/.session-secret` and drop the env
var. With those two carried over, everything (keeps, users, connections)
survives intact.

CI runs the full test suite before any image is built or pushed, so a failing
test never ships.

## Reverse proxy

Run Keeparr on its own **subdomain** (e.g. `keeparr.example.net`). Subpath
hosting (`example.net/keeparr`) is **not supported** — Next.js bakes the base
path in at build time, so like Overseerr/Jellyseerr (the same stack), Keeparr
is subdomain-only.

Keeparr is proxy-friendly out of the box: the session cookie is marked `Secure`
when the request arrives with `X-Forwarded-Proto: https`, so a TLS-terminating
proxy just works. Set **Application URL** (Settings → General, or the `APP_URL`
env var) to your public URL so the Plex sign-in redirect lands back on it.

**Nginx Proxy Manager**: add a Proxy Host for `keeparr.example.net` →
`http://<server-ip>:8767`, enable Websockets Support (harmless; Keeparr doesn't
need it) and your SSL cert. Done.

**nginx**:

```nginx
server {
    listen 443 ssl http2;
    server_name keeparr.example.net;
    # ssl_certificate ...; ssl_certificate_key ...;

    location / {
        proxy_pass http://127.0.0.1:8767;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }
}
```

**Caddy**:

```caddy
keeparr.example.net {
    reverse_proxy 127.0.0.1:8767
}
```

## Backups

Everything Keeparr stores — keeps, users, watch/request caches, settings
(secrets stay encrypted) — lives in one SQLite file, so a backup is one file.

- The **Backup** job snapshots the database daily (08:00 by default; schedule it
  in Settings → Jobs) using SQLite's online-backup API — safe while the app runs.
- Old backups are pruned past the **retention** count (default 14, configurable
  in Settings → Jobs → Backups).
- **Settings → Jobs → Backups** lists snapshots with **Download / Restore /
  Delete**. Restore snapshots the current database first (`keeparr-pre-restore-…`)
  before replacing it, so a mistaken restore is itself reversible.
- Before taking that safety snapshot or replacing live data, restore validates an
  isolated copy (SQLite integrity, Keeparr core tables, migration compatibility,
  current columns/keys and foreign keys). Damaged or incompatible files are
  rejected without changing live data or the selected backup. Older compatible
  backups are migrated on the copy. There is no schema-version marker yet, so
  this checks actual compatibility rather than guaranteeing downgrade detection.
- Files live in `DATA_DIR/backups/` (`/data/backups` in Docker) — include that
  folder (or just `DATA_DIR`) in your host backup tool for off-box copies.

## API

Keeparr has a small JSON API. Interactive docs live at **`/api-docs`** (sign-in
required), backed by the OpenAPI spec at `/api/openapi.json` (also in the repo
root as `openapi.json`).

- `GET /api/auth/me` is public session discovery and includes the signed-in user's
  nullable `locale` account preference when a valid session exists.
- `PUT /api/preferences/locale` is session-only and accepts exactly
  `{ "locale": "de" }` or `{ "locale": "en" }`; it persists the preference for
  the current account.

- Most endpoints use the session cookie from the web login.
- `GET /api/reclaim-queue` is session-only and powers Smart Reclaim; it does not
  accept the automation API key.
- Cleanup Campaign endpoints are also web-session-only: household members may list,
  inspect, and review campaigns; creating, closing, and downloading CSV exports require
  an admin session. They intentionally do not accept the automation API key.
- For automation, generate an **API key** (Settings → General → API access) and
  send it as the `X-Api-Key` header. It works on `GET/POST /api/admin/jobs`
  (read job status / trigger refreshes) and `GET /api/stats` (largest /
  reclaimable / never-watched / marked-for-delete views).
- `GET /api/automation/releases` is the optional read-only Cleanup Campaign
  bridge. It accepts an admin session or `X-Api-Key`, but returns data only after
  the separate **Enable read-only automation bridge** opt-in is saved. Only
  reviewed, currently unprotected items from closed campaigns are returned; one
  latest closed-campaign record is emitted per media-server item. Consumers must
  treat each response as the full current desired set and stop acting on ids that
  disappear after a household keep.

### Maintainerr hand-off

Keeparr can mirror eligible titles into dedicated Maintainerr movie and show
collections while keeping deletion responsibility outside Keeparr. Immediate
candidates combine requester **OK to delete** marks with reviewed releases from
closed cleanup campaigns and remain subject to the configured server-wide watch
age. Automatic candidates use the independently configurable movie/show requester and household rules
described above, then complete Keeparr's persistent observation period before
Maintainerr sees them. A live Keep excludes every source immediately:

Series released with **Archive existing seasons** are excluded from every Maintainerr
source, including campaign and automatic-rule matches. If Keeparr had already added
such a series to its Maintainerr collection, the next hand-off removes that membership.
This archive safety rule also removes an existing manual membership from the selected
Keeparr Maintainerr collection; unrelated manual members remain untouched.
For non-running titles, a conflicting **Release title** decision takes precedence
and keeps the normal full-title Maintainerr workflow active. Running Sonarr series
are always excluded from full-title removal, regardless of individual release modes.

After a fully successful Seerr request refresh, active media without a known Seerr
requester is assigned to the configured Keeparr Owner/Admin (for example
`CaptSonic`). This uses the stable account id rather than the display name. A real
Seerr requester always replaces the fallback assignment, and a partial or failed
refresh never creates new fallback assignments. The Owner/Admin's watch history is
therefore used for the 180-day requester rule on otherwise unassigned media; the
global Keep veto remains unchanged.

When an Owner/Admin fallback is first introduced (or the configured Owner changes),
Keeparr re-opens those titles in that Owner's **Keep** feed by clearing only their
older **Don't care** decisions for the fallback set. Newly assigned fallback titles
are likewise presented once. A subsequent deliberate **Don't care** remains in
effect across normal request refreshes; Keeps and delete approvals are never cleared.

1. In Maintainerr create one rule group per media-server library/type, turn
   **Use rules** off, disable *arr tagging, and configure the desired action and
   grace period. Leave **Keep in Maintainerr only** off if users should see the
   collection on Plex/Jellyfin/Emby.
2. In **Settings → Connections → Maintainerr**, enter the private Maintainerr URL
   (for example `http://maintainerr:6246`), load collections, select the matching
   movie/show collections (one per media library, including additional libraries
   such as children's shows), set the minimum time since the last server-wide watch
   for explicit releases (180 days by default), set the automatic-rule observation
   period (30 days by default), enable the hand-off, and save.
   Collections are selected with checkboxes; existing single-target settings are
   retained automatically. Selecting multiple targets for the same library blocks
   planning before any membership writes. Review the preview when removing a target:
   Keeparr withdraws its own memberships from deselected collections.
3. Run **Maintainerr hand-off** under **Settings → Jobs**, or leave its default
   five-minute schedule enabled.

The admin-only **Settings → Maintainerr** Control Center shows a read-only dry run
of that exact hand-off plan: collection totals, planned additions/removals, unchanged
Keeparr-owned and foreign manual members, automatic rules still under observation
(including their due date), and per-title reasons such as global Keep, recent watch,
missing media, or an unavailable live check. Refreshing the dry run never writes
membership, ownership, or observation state; the explicit **Run hand-off now**
button uses the normal single-flight job runner and reloads the plan afterwards.

An inactive requester is never sufficient to bypass another viewer's recent
playback: every automatic rule additionally requires no server-wide watch within
the configured hand-off watch-age window (default 180 days), even if the household
inactivity rule is disabled. A recent watch resets automatic observation on the
next successful hand-off job. This protection also applies to automatic archive
targets. On Plex, plans additionally check Tautulli's live activity; playing,
paused and buffering episodes protect the whole series, regardless of requester.
An unavailable or malformed activity response aborts planning without membership
writes. Existing Keeparr-owned hand-offs are withdrawn on a successful check when
another viewer is watching; foreign/manual Maintainerr membership is not claimed.
This is a check at planning time, not an atomic interlock with Maintainerr's later
deletion: Keep and a sufficient Maintainerr grace period remain important.
Live playback protection currently covers Plex/Tautulli; Jellyfin/Emby continue
to use their synchronized watch history.

For large libraries, availability checks use a continuously refilled pool of up
to eight reads; Plex collection reads use up to eight. Independent availability,
collection-protection and Maintainerr reads overlap. The Control Center reports
total and per-phase milliseconds, checked candidates and included non-ignored
Plex collections. Phase timings overlap and should not be added together.
Approvals reuse their freshly validated read-only plan for the response; execution
always rebuilds and validates a live plan. Failed collection reads still pause
reconciliation, and observation clocks are never advanced by previews.

The last successful preview is kept in process memory and displayed immediately
while a fresh live check runs. Saved previews show their original timestamp and
an explicit warning; all actions stay disabled until the live check succeeds.
`GET /api/admin/maintainerr-preview?snapshot=1` returns `{preview: ... | null}`
without external calls. Snapshots are admin-only, are not persisted across
restarts, and are inaccessible after configuration changes. Approvals and runs
invalidate them. Concurrent live preview requests share one in-flight read for
the same configuration; execution and approvals never reuse that read or cache.
The expandable Plex diagnostics count listing/metadata/member-page requests,
ignored collections and memberships, plus the five slowest collections.
This exposes slow smart collections and pagination costs without weakening checks.
Collection listings request `includeOptionalElements=Label` to avoid redundant
metadata reads when Plex supplies labels inline. Missing labels still trigger
the same validated live metadata fallback; this is a hint, not a guarantee of
fewer requests on every server. Request durations are reported separately as
`listingMs`, `metadataMs` and `memberMs`, with metadata/member times also shown
for the slowest collections. These are summed request times (including response
bodies), not wall-clock runtime: parallel requests overlap.
The collection pool defaults to eight; set `PLEX_COLLECTION_CONCURRENCY=4` and
restart/recreate the container to compare with the previous limit or reduce Plex
load, or set it to `6` for an intermediate comparison (`8` restores the default;
other values also use eight). The Control Center
shows the configured limit, peak active requests and the member endpoint path of
the slowest collections (without credentials). The server-provided collection key
and `/children` membership endpoint remain unchanged, including smart collections.
Compare several fresh previews at each limit; more concurrency is not a guarantee
of faster Plex responses. No live execution checks are skipped or cached.
Member pages request reduced payloads with `excludeElements`/`excludeFields`:
unused playback and display metadata is omitted where Plex supports these hints.
Every member ID and pagination total is still read and validated; collection
labels are read separately without exclusions. Actual speedups depend on PMS.

Three additional safeguards protect Maintainerr's grace periods and large plans:

- **Mass-change stop:** a plan is blocked when one collection has at least 10
  changes affecting at least 25% of its current/desired baseline, or when the full
  plan reaches 50 changes. The Control Center can approve exactly the current
  SHA-256-signed operation set once. Any changed add/remove id invalidates approval.
- **Unexpected re-add stop:** if a Keeparr-owned, still-desired member disappears
  from Maintainerr, Keeparr keeps ownership but does not add it back automatically.
  The title is shown as **Re-add blocked** and can be approved individually once.
  Blocked rows can also be selected together (including all visible blocked rows)
  and approved once as a group. The server validates the entire selection against
  one fresh live plan before saving any approvals; a stale member rejects the whole
  selection. Approval does not execute a hand-off or bypass protection gates.
- **Persistent history:** successful adds/removes, approvals, paused runs, mass
  blocks, and re-add blocks are stored as immutable title/collection snapshots.
  Repeated identical pause/block events are limited to one per six hours; the most
  recent 1000 events are retained and the Control Center shows the newest 100.

#### Plex movie collection protection

Automatic movie hand-off preserves Plex collections, including smart collections.
Every present collection member must satisfy the hand-off rules, including its
observation period. A Keep, an ineligible movie, or an unknown member protects the
whole collection. Protection propagates through overlapping collections.

The configured Maintainerr hand-off destinations are operational queues, not
film-series protection groups. Plex collections with the exact destination title
in that destination's movie library are excluded, including previously owned
destinations being reconciled. Similar names and collections in other libraries
are not excluded. Avoid giving an unrelated collection the exact same name in
the same library. Other collections sharing those movies remain protected.

Agregarr-managed collections are ignored: Keeparr checks **collection labels**
starting with `agregarr` (case-insensitive), not collection titles or labels on
individual movies. Missing listing labels are read from collection metadata. A
movie in both an ignored Agregarr collection and a normal collection is still
protected by the normal collection.

Thematic movie collections whose titles start with **Based on** (case-insensitive,
for example `Based on Books` or `Based on True Events`) are also ignored for
collection protection. Membership in another, normal collection still protects
the movie. All other hand-off safety checks continue to apply.

Membership is read live from every selected movie library, even when no movie is
currently eligible. Failed collection reads pause both additions and withdrawals.
Explicit requester/campaign releases remain individual decisions, subject to the
normal Keep and watch-age checks. This protection is Plex-only; Radarr film-series
metadata is not used, and it is not implemented for Jellyfin/Emby.

In the Control Center, rows with collection-protection causes offer expandable
**Protecting movies** details next to their status, in addition to the tooltip.
The list shows each protecting movie's title, year, media ID and localized reason,
including causes propagated through overlapping collections. Details use the
displayed preview, make no extra requests and never approve or execute a release.
They list protecting movies, not the names of the underlying Plex collections.

#### Live checks and membership safety

Each hand-off resolves every candidate directly against the media server before
writing Maintainerr memberships. Titles deleted since Keeparr's last full library
scan and Plex metadata whose file parts are unavailable are excluded immediately.
The next full library scan tombstones Plex trash entries even while Plex retains
their metadata; the following hand-off then retires stale local ownership without
re-adding the handled title. Ownership rows whose remote member is already absent
are internal cleanup only and are omitted from the Control Center decisions.
If those live checks cannot be completed safely,
Keeparr pauses reconciliation: it neither adds nor removes anything, so a transient
media-server error cannot reset Maintainerr's grace period. A running watch refresh
continues to use the last successfully validated cache for the same source.
Maintainerr requests allow up to 60 seconds because membership reads for large
visible collections can take longer than ordinary connector health checks.

The job validates every selected collection and reads every membership before
writing. It removes no-longer-released Keeparr-owned memberships first, then adds
new releases as manual members. Existing members that Keeparr did not add are
left untouched except for archive-workflow safety exclusions in Keeparr's target
collections, as described above. It calls only Maintainerr's internal collection membership
endpoints — never collection handling, media deletion, Servarr deletion, or Seerr
deletion. The job hard-fails before writing if **Use rules** is enabled, a
collection is inactive or wrongly typed, or *arr tagging is on. Keeparr does not
restrict collection visibility and deliberately does not validate or execute the
collection action: Maintainerr owns its countdown, handling, and deletion policy.
Watch history must have completed at least one successful refresh for the currently
configured source (Tautulli for Plex, native history for Jellyfin/Emby). A later
running or failed refresh keeps using that last trusted cache and does not change
memberships. If the source fingerprint is missing or no longer matches, the job adds
nothing and withdraws its own memberships so Maintainerr cannot delete based on
unknown watch data.
To move to another Maintainerr instance, disable the hand-off and run the job
once so Keeparr removes its old memberships; URL changes are blocked while any
Keeparr-owned remote memberships remain.

Maintainerr 3.27 has no inbound API authentication. Keep its port on a private
Docker/LAN network or protect it with an authenticating reverse proxy; do not
expose it directly to the internet. Start with **Do nothing** to verify membership
sync before enabling a destructive action in Maintainerr.

```bash
# Trigger the library scan from a cron/script:
curl -X POST -H "X-Api-Key: <key>" -H "Content-Type: application/json" \
  -d '{"job":"library"}' https://keeparr.example.net/api/admin/jobs

# Pull the current report-only hand-off set (after enabling the bridge):
curl -H "X-Api-Key: <key>" \
  https://keeparr.example.net/api/automation/releases
```

**Telemetry: none.** Keeparr never phones home; its only outbound call beyond
your own services is the GitHub release check for the update notice.

### Series archive suggestions and observation

Open **Settings → Archive → Pending series** (German: **Archivierung → Ausstehende
Serien**) for explicit archive releases and automatic running-series suggestions.
Sonarr statuses `continuing`, `returning`, and `returning series` identify running
series, which must never enter Maintainerr full-title removal. After admin preview
and confirmation, only existing episode files are removed through Sonarr; the series
itself is retained. Archiving is not a backup of the original files: restore requests
a new download through Sonarr.

Automatic suggestions require an enabled Maintainerr hand-off, a selected show
collection/library, an enabled matching automatic show rule, trusted watch data,
and no household Keep. Sonarr matching/status comes from the *arr sync. The list
shows candidates before their observation period is complete:

| Status | Meaning | Preview/execution |
| --- | --- | --- |
| Waiting for successful sync / Wartet auf erfolgreichen Sync | A rule matches, but no persisted observation clock exists yet. | Blocked |
| Observing · due … / In Beobachtung · fällig am … | Observation is running; the date is based on its persisted start and the configured show observation period. | Blocked |
| Ready for preview / Bereit zur Vorschau | At least one matching rule has completed observation. | Admin preview and confirmation still required |

Opening or refreshing the dashboard does not start, advance, or reset observation.
Only a successful **Maintainerr hand-off** job with trusted watch data and successful
live checks persists the clocks, including those for archive-only series. Both preview
and execution recheck automatic eligibility; direct API calls cannot bypass the
observation period. Explicit requester archive releases retain their separate consent
path and do not require automatic-rule observation.

If the list is empty, check the automatic show rules and selected library under
**Settings → Connections → Maintainerr**, Sonarr matching in the *arr cache, household
Keeps, and the watch and Maintainerr jobs under **Settings → Jobs**. After updating,
run the relevant syncs and refresh the archive page. Already-existing Maintainerr
memberships remain visible in its Control Center as removal operations until a
successful hand-off removes them; this does not make them new full-title candidates.
If a previous version reset an observation clock, the next successful sync starts a
fresh period rather than bypassing the safety delay.

## Health checks

Admins get a standing **Health** card (Settings → Jobs) and a ⚠ chip in the top
bar when something needs attention. Each warning links to a section below.

### Media server not configured

No Plex/Jellyfin/Emby connection is stored, so nothing can sync. Connect your
server under **Settings → Connections** (Plex: sign in + pick the server;
Jellyfin/Emby: URL + credentials at first-run setup).

### A job is failing

A scheduled job's last run errored — the message shows the cause. Common ones:
the media server/Tautulli/Seerr/Sonarr/Radarr is unreachable (wrong URL/API key,
container down) or a network blip. Fix the connection under **Settings →
Connections**, then re-run the job from **Settings → Jobs**. The Logs tab has
the full history.

### A job is stale

The job hasn't succeeded in over twice its schedule. Usually the app was
stopped for a while (fine — it catches up), or the in-process scheduler is
stuck; restarting the container recovers it. Run the job manually from
**Settings → Jobs** to confirm it works.

### No storage mappings

Libraries are managed but no library is mapped to a disk path, so Big Picture
can't show capacity/free space. Mount your media shares into the container
(read-only) and map each library under **Settings → Connections → Storage**.

### Backups disabled

The Backup job is set to manual-only. Give it a schedule under **Settings →
Jobs** (daily is plenty) so your keeps/settings are snapshotted automatically.

### Updating

A newer release is out. Every push to `main` publishes a versioned image to
the configured GHCR repository (upstream: `ghcr.io/drohack/keeparr`; forks:
`ghcr.io/<owner>/keeparr`) — pull it and restart:

```bash
docker compose pull
docker compose up -d
```

(Unraid: update from the Community Applications / Docker tab as usual.) Your
data carries over (it lives in the mounted `data/` volume).

## How "size on disk" is computed

Plex stores file size on `Media[].Part[].size` (bytes). Movies have it inline;
series do not, so Keeparr calls `/library/metadata/{ratingKey}/allLeaves` once
per show and sums every episode's parts — counting each **physical file once**, so
a multi-episode file (where Plex reports the full size on every episode it holds)
isn't multiplied. Jellyfin/Emby work the same way via `MediaSources[].Size` (summed
across a series' episodes, deduped by file path). Results are cached in SQLite, so
pages read instantly. Because the per-show calls are the expensive part, the **Library size**
job is separate from the cheap **Full library scan** job — schedule the size
recompute less often (default daily at 6 AM) and the inventory refresh more often
(default daily at 3 AM, with the cheap *Recently Added* scan filling the gap every
5 minutes), or run either on demand. Jobs are checked each minute and fire
when due.

## Media item IDs (one backend per instance)

Keeparr targets a **single** media server per install (like Seerr's `mediaServerType`).
Internally every item is keyed by an opaque **`rating_key`** (a `TEXT` column): for Plex
that's the Plex `ratingKey`, for Jellyfin/Emby it's the stable Jellyfin item id. Nothing
parses or assumes a format, and only one backend is ever active in a database, so the ids
are always internally consistent — **no schema change is needed to support the three
backends** (cross-server matching for Sonarr/Radarr/Seerr uses the stable `tmdb`/`tvdb`
ids instead). Switching an existing install to a *different* backend would leave the old
backend's ids (and the keeps/watch tied to them) unmatched — so choose your backend at
setup and stick with it.

## Contributing

Issues and pull requests are welcome — it's meant to be a small, friendly
companion to the *arr / Plex self-hosting stack. Before opening a PR, run
`npm run verify` (tests + production build); the Docker image build also gates on
the test suite.

## License

[MIT](LICENSE) — free and open source. Use it, fork it, ship it.
