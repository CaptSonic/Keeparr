import { getDb } from './db';
import { defaultMaintainerrRules, type MaintainerrAutomaticRules } from './maintainerr-rules';
import { FEED_MOVIE_RESERVE_MIN, FEED_MOVIE_RESERVE_RATIO } from './config';
import type {
  AdminUserRow,
  AutomationReleaseItem,
  CleanupCampaignDetail,
  CleanupCampaignItem,
  CleanupCampaignSummary,
  JobRun,
  JobState,
  MaintainerrHistoryEvent,
  LibraryKind,
  LogRow,
  MediaItem,
  ReleaseMode,
  SessionUser,
  SyncStatus,
} from './types';
import type { Locale } from './i18n';

const now = () => Math.floor(Date.now() / 1000);

// ---------------------------------------------------------------------------
// Settings (key/value). Token values are encrypted by the caller before set.
// ---------------------------------------------------------------------------

export function getSetting(key: string): string | null {
  const row = getDb()
    .prepare('SELECT value FROM settings WHERE key = ?')
    .get(key) as { value: string } | undefined;
  return row?.value ?? null;
}

export function setSetting(key: string, value: string): void {
  getDb()
    .prepare(
      `INSERT INTO settings (key, value) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`
    )
    .run(key, value);
}

export function deleteSetting(key: string): void {
  getDb().prepare('DELETE FROM settings WHERE key = ?').run(key);
}

export function getAllSettings(): Record<string, string> {
  const rows = getDb().prepare('SELECT key, value FROM settings').all() as {
    key: string;
    value: string;
  }[];
  return Object.fromEntries(rows.map((r) => [r.key, r.value]));
}

// ---------------------------------------------------------------------------
// Users
// ---------------------------------------------------------------------------

export function countAdmins(): number {
  const row = getDb()
    .prepare('SELECT COUNT(*) AS n FROM users WHERE is_admin = 1')
    .get() as { n: number };
  return row.n;
}

export function countUsers(): number {
  const row = getDb()
    .prepare('SELECT COUNT(*) AS n FROM users')
    .get() as { n: number };
  return row.n;
}

export interface UpsertUserInput {
  plexUserId: string;
  username: string | null;
  email: string | null;
  thumb: string | null;
  isAdmin: boolean;
  /** Initial enabled state on first insert (default true); preserved on update. */
  enabled?: boolean;
}

/**
 * Insert or update a user, recording the login time. Preserves is_admin once set
 * and never changes `enabled` on update (set it explicitly via setUserEnabled).
 */
export function upsertUser(input: UpsertUserInput): void {
  getDb()
    .prepare(
      `INSERT INTO users (plex_user_id, username, email, thumb, is_admin, enabled, created_at, last_login)
       VALUES (@plexUserId, @username, @email, @thumb, @isAdmin, @enabled, @ts, @ts)
       ON CONFLICT(plex_user_id) DO UPDATE SET
         username   = excluded.username,
         email      = excluded.email,
         thumb      = excluded.thumb,
         is_admin   = MAX(users.is_admin, excluded.is_admin),
         last_login = excluded.last_login`
    )
    .run({
      plexUserId: input.plexUserId,
      username: input.username,
      email: input.email,
      thumb: input.thumb,
      isAdmin: input.isAdmin ? 1 : 0,
      enabled: input.enabled === false ? 0 : 1,
      ts: now(),
    });
}

export function getUser(plexUserId: string): SessionUser | null {
  const row = getDb()
    .prepare(
      'SELECT plex_user_id, username, email, thumb, is_admin, enabled, locale FROM users WHERE plex_user_id = ?'
    )
    .get(plexUserId) as
    | {
        plex_user_id: string;
        username: string | null;
        email: string | null;
        thumb: string | null;
        is_admin: number;
        enabled: number;
        locale: Locale | null;
      }
    | undefined;
  if (!row) return null;
  return {
    plexUserId: row.plex_user_id,
    username: row.username,
    email: row.email,
    thumb: row.thumb,
    isAdmin: row.is_admin === 1,
    enabled: row.enabled === 1,
    locale: row.locale,
  };
}

/** Persist a personal UI language without affecting identity or session state. */
export function setUserLocale(plexUserId: string, locale: Locale): boolean {
  const result = getDb()
    .prepare(`UPDATE users SET locale = ? WHERE plex_user_id = ?`)
    .run(locale, plexUserId);
  return result.changes > 0;
}

/**
 * List every user who has logged in, admins first then most-recently-seen.
 * `isOwner` is not stored here — the caller annotates it via getOwnerId().
 */
export function listUsers(): Omit<AdminUserRow, 'isOwner'>[] {
  const rows = getDb()
    .prepare(
      `SELECT plex_user_id, username, email, thumb, is_admin, enabled, last_login, created_at
       FROM users
       ORDER BY is_admin DESC, last_login DESC`
    )
    .all() as {
    plex_user_id: string;
    username: string | null;
    email: string | null;
    thumb: string | null;
    is_admin: number;
    enabled: number;
    last_login: number | null;
    created_at: number;
  }[];
  return rows.map((r) => ({
    plexUserId: r.plex_user_id,
    username: r.username,
    email: r.email,
    thumb: r.thumb,
    isAdmin: r.is_admin === 1,
    enabled: r.enabled === 1,
    lastLogin: r.last_login,
    createdAt: r.created_at,
  }));
}

/**
 * Explicitly set or clear a user's admin flag. The deliberate counterpart to
 * upsertUser, whose MAX(is_admin, …) clause can only ever raise the flag.
 */
export function setUserAdmin(plexUserId: string, isAdmin: boolean): void {
  getDb()
    .prepare('UPDATE users SET is_admin = ? WHERE plex_user_id = ?')
    .run(isAdmin ? 1 : 0, plexUserId);
}

/** Enable or block a user from signing in. Blocking also invalidates any tokens
 *  they already hold (bump the epoch) so a captured session dies immediately. */
export function setUserEnabled(plexUserId: string, enabled: boolean): void {
  const db = getDb();
  if (enabled) {
    db.prepare('UPDATE users SET enabled = 1 WHERE plex_user_id = ?').run(plexUserId);
  } else {
    db.prepare(
      'UPDATE users SET enabled = 0, session_epoch = session_epoch + 1 WHERE plex_user_id = ?'
    ).run(plexUserId);
  }
}

/** The user's current session epoch (0 if unknown). Tokens carry the epoch at
 *  mint time; a mismatch means the token was invalidated (logout-all / disable). */
export function getUserEpoch(plexUserId: string): number {
  const row = getDb()
    .prepare('SELECT session_epoch FROM users WHERE plex_user_id = ?')
    .get(plexUserId) as { session_epoch: number } | undefined;
  return row?.session_epoch ?? 0;
}

/** Invalidate all of a user's outstanding session tokens (sign out everywhere). */
export function bumpSessionEpoch(plexUserId: string): void {
  getDb()
    .prepare('UPDATE users SET session_epoch = session_epoch + 1 WHERE plex_user_id = ?')
    .run(plexUserId);
}

// ---------------------------------------------------------------------------
// Media items (sync writes these)
// ---------------------------------------------------------------------------

export interface UpsertMediaInput {
  ratingKey: string;
  sectionId: string;
  libraryKind: LibraryKind;
  title: string;
  year: number | null;
  thumb: string | null;
  sizeBytes: number;
  addedAt: number | null;
  guidTmdb: string | null;
  guidTvdb: string | null;
  /** imdb id(s) ("tt…"), CSV when Plex lists several. Optional for back-compat. */
  guidImdb?: string | null;
}

const upsertMediaStmt = () =>
  getDb().prepare(
    `INSERT INTO media_items
       (rating_key, section_id, library_kind, title, year, thumb, size_bytes,
        added_at, guid_tmdb, guid_tvdb, guid_imdb, last_synced, removed)
     VALUES
       (@ratingKey, @sectionId, @libraryKind, @title, @year, @thumb, @sizeBytes,
        @addedAt, @guidTmdb, @guidTvdb, @guidImdb, @ts, 0)
     ON CONFLICT(rating_key) DO UPDATE SET
       section_id   = excluded.section_id,
       library_kind = excluded.library_kind,
       title        = excluded.title,
       year         = excluded.year,
       thumb        = excluded.thumb,
       size_bytes   = excluded.size_bytes,
       added_at     = excluded.added_at,
       guid_tmdb    = excluded.guid_tmdb,
       guid_tvdb    = excluded.guid_tvdb,
       guid_imdb    = excluded.guid_imdb,
       last_synced  = excluded.last_synced,
       removed      = 0`
  );

/**
 * Upsert a batch of media items in a single transaction. Returns count.
 *
 * Pass a single `syncedAt` for the whole sync so every touched item shares one
 * last_synced value; then call tombstoneStale(syncedAt) afterwards to remove
 * anything not re-touched. Defaults to now() for ad-hoc writes.
 */
export function upsertMediaBatch(
  items: UpsertMediaInput[],
  syncedAt: number = now()
): number {
  const db = getDb();
  const stmt = upsertMediaStmt();
  const run = db.transaction((rows: UpsertMediaInput[]) => {
    for (const r of rows) {
      stmt.run({ ...r, guidImdb: r.guidImdb ?? null, ts: syncedAt });
    }
  });
  run(items);
  return items.length;
}

/**
 * Tombstone any non-removed item whose last_synced is older than `before`.
 * Called at the end of a full sync (with that sync's timestamp) so items
 * deleted in Plex disappear here. `excludeSectionIds` shields sections whose
 * scan returned no items (an empty-but-200 backend hiccup must not tombstone
 * a whole library). An explicit presentRatingKeys snapshot avoids timestamp
 * collisions when consecutive scans run within the same second.
 * Returns the number of items tombstoned.
 */
export function tombstoneStale(
  before: number,
  excludeSectionIds: string[] = [],
  presentRatingKeys?: string[]
): number {
  const notIn = excludeSectionIds.length
    ? ` AND section_id NOT IN (${excludeSectionIds.map(() => '?').join(',')})`
    : '';
  const info = getDb()
    .prepare(
      `UPDATE media_items SET removed = 1 WHERE removed = 0 AND ${presentRatingKeys
        ? 'rating_key NOT IN (SELECT value FROM json_each(?))'
        : 'last_synced < ?'}${notIn}`
    )
    .run(presentRatingKeys ? JSON.stringify(presentRatingKeys) : before, ...excludeSectionIds);
  return info.changes;
}

export function getMediaItem(ratingKey: string): MediaItem | null {
  return (
    (getDb()
      .prepare('SELECT * FROM media_items WHERE rating_key = ?')
      .get(ratingKey) as MediaItem | undefined) ?? null
  );
}

/** Cached inventory for verifying a suspiciously empty section, not for display. */
export function sectionInventory(sectionId: string): { ratingKey: string; kind: LibraryKind }[] {
  return getDb().prepare(`SELECT rating_key AS ratingKey, library_kind AS kind FROM media_items
    WHERE section_id = ? AND removed = 0`).all(sectionId) as { ratingKey: string; kind: LibraryKind }[];
}

/** Read labels and Keep vetoes only for the requested remote members. Chunked
 * to avoid SQLite parameter limits without loading the entire media library. */
export function maintainerrMemberDetails(ratingKeys: string[]): Map<string, {
  title: string; year: number | null; kept: number;
}> {
  const result = new Map<string, { title: string; year: number | null; kept: number }>();
  const keys = [...new Set(ratingKeys)];
  for (let offset = 0; offset < keys.length; offset += 500) {
    const batch = keys.slice(offset, offset + 500);
    const rows = getDb().prepare(
      `SELECT m.rating_key, m.title, m.year,
              EXISTS (SELECT 1 FROM keeps k WHERE k.rating_key = m.rating_key) AS kept
         FROM media_items m WHERE m.rating_key IN (${batch.map(() => '?').join(',')})`
    ).all(...batch) as { rating_key: string; title: string; year: number | null; kept: number }[];
    for (const row of rows) result.set(row.rating_key, row);
  }
  return result;
}

/** Like getMediaItem but excludes tombstoned rows — the existence gate for
 *  mutations (keeping/skipping an item that's gone from the server is a 404). */
export function getActiveMediaItem(ratingKey: string): MediaItem | null {
  return (
    (getDb()
      .prepare('SELECT * FROM media_items WHERE rating_key = ? AND removed = 0')
      .get(ratingKey) as MediaItem | undefined) ?? null
  );
}

// ---------------------------------------------------------------------------
// Keeps (per-user; an item is "protected" if ANYONE keeps it)
// ---------------------------------------------------------------------------

/** Whether anyone keeps this item (= protected from reclaim). */
export function isKept(ratingKey: string): boolean {
  const row = getDb()
    .prepare('SELECT 1 FROM keeps WHERE rating_key = ?')
    .get(ratingKey);
  return !!row;
}

/** Whether THIS user keeps this item. */
export function isKeptByUser(plexUserId: string, ratingKey: string): boolean {
  const row = getDb()
    .prepare('SELECT 1 FROM keeps WHERE plex_user_id = ? AND rating_key = ?')
    .get(plexUserId, ratingKey);
  return !!row;
}

/** Add this user's keep. No-op if they already keep it. True if newly kept. */
export function addKeep(plexUserId: string, ratingKey: string): boolean {
  const info = getDb()
    .prepare(
      `INSERT INTO keeps (plex_user_id, rating_key, kept_at) VALUES (?, ?, ?)
       ON CONFLICT(plex_user_id, rating_key) DO NOTHING`
    )
    .run(plexUserId, ratingKey, now());
  return info.changes > 0;
}

/** Remove only THIS user's keep (never another user's). True if a row was removed. */
export function removeKeep(plexUserId: string, ratingKey: string): boolean {
  const info = getDb()
    .prepare('DELETE FROM keeps WHERE plex_user_id = ? AND rating_key = ?')
    .run(plexUserId, ratingKey);
  return info.changes > 0;
}

/**
 * Set this user's keep AND clear their "don't care" / "OK to delete" for the
 * item, atomically (the three states are mutually exclusive; separate
 * autocommit statements could be torn by a crash). True if newly kept.
 */
export function applyKeep(plexUserId: string, ratingKey: string): boolean {
  const db = getDb();
  return db.transaction(() => {
    const info = db
      .prepare(
        `INSERT INTO keeps (plex_user_id, rating_key, kept_at) VALUES (?, ?, ?)
         ON CONFLICT(plex_user_id, rating_key) DO NOTHING`
      )
      .run(plexUserId, ratingKey, now());
    db.prepare('DELETE FROM user_skips WHERE plex_user_id = ? AND rating_key = ?').run(
      plexUserId,
      ratingKey
    );
    db.prepare('DELETE FROM user_deletes WHERE plex_user_id = ? AND rating_key = ?').run(
      plexUserId,
      ratingKey
    );
    return info.changes > 0;
  })();
}

// ---------------------------------------------------------------------------
// Per-user skips ("don't care about the rest")
// ---------------------------------------------------------------------------

/**
 * Batch "don't care": skip every EXISTING, non-tombstoned key and clear this
 * user's keep / "OK to delete" marks for them, all in one transaction (same
 * exclusivity as the single-item routes — the old insert-only version let a
 * crafted batch leave an item both kept and skipped). Unknown/tombstoned keys
 * are silently dropped. Returns the number of newly skipped items.
 */
export function applySkipBatch(plexUserId: string, ratingKeys: string[]): number {
  if (ratingKeys.length === 0) return 0;
  const db = getDb();
  const ph = ratingKeys.map(() => '?').join(',');
  return db.transaction(() => {
    const info = db
      .prepare(
        `INSERT INTO user_skips (plex_user_id, rating_key, skipped_at)
         SELECT ?, rating_key, ? FROM media_items
         WHERE removed = 0 AND rating_key IN (${ph})
         ON CONFLICT(plex_user_id, rating_key) DO NOTHING`
      )
      .run(plexUserId, now(), ...ratingKeys);
    db.prepare(
      `DELETE FROM keeps WHERE plex_user_id = ? AND rating_key IN (${ph})`
    ).run(plexUserId, ...ratingKeys);
    db.prepare(
      `DELETE FROM user_deletes WHERE plex_user_id = ? AND rating_key IN (${ph})`
    ).run(plexUserId, ...ratingKeys);
    return info.changes;
  })();
}

/** Mark a single item "don't care" for this user. True if newly inserted. */
export function addSkip(plexUserId: string, ratingKey: string): boolean {
  const info = getDb()
    .prepare(
      `INSERT INTO user_skips (plex_user_id, rating_key, skipped_at) VALUES (?, ?, ?)
       ON CONFLICT(plex_user_id, rating_key) DO NOTHING`
    )
    .run(plexUserId, ratingKey, now());
  return info.changes > 0;
}

/** Clear a single "don't care" for this user. True if a row was removed. */
export function removeSkip(plexUserId: string, ratingKey: string): boolean {
  const info = getDb()
    .prepare(
      'DELETE FROM user_skips WHERE plex_user_id = ? AND rating_key = ?'
    )
    .run(plexUserId, ratingKey);
  return info.changes > 0;
}

/**
 * Set this user's "don't care" AND clear their keep / "OK to delete" for the
 * item, atomically. True if newly skipped.
 */
export function applySkip(plexUserId: string, ratingKey: string): boolean {
  const db = getDb();
  return db.transaction(() => {
    const info = db
      .prepare(
        `INSERT INTO user_skips (plex_user_id, rating_key, skipped_at) VALUES (?, ?, ?)
         ON CONFLICT(plex_user_id, rating_key) DO NOTHING`
      )
      .run(plexUserId, ratingKey, now());
    db.prepare('DELETE FROM keeps WHERE plex_user_id = ? AND rating_key = ?').run(
      plexUserId,
      ratingKey
    );
    db.prepare('DELETE FROM user_deletes WHERE plex_user_id = ? AND rating_key = ?').run(
      plexUserId,
      ratingKey
    );
    return info.changes > 0;
  })();
}

/** Whether this user has marked an item "don't care". */
export function isSkipped(plexUserId: string, ratingKey: string): boolean {
  const row = getDb()
    .prepare(
      'SELECT 1 AS n FROM user_skips WHERE plex_user_id = ? AND rating_key = ?'
    )
    .get(plexUserId, ratingKey) as { n: number } | undefined;
  return !!row;
}

// ---------------------------------------------------------------------------
// Per-user "OK to delete" (the original Seerr requester signing off)
// ---------------------------------------------------------------------------

/** Whether this user requested this item on Seerr (the gate for OK-to-delete). */
export function isRequestedByUser(
  plexUserId: string,
  ratingKey: string
): boolean {
  const row = getDb()
    .prepare(
      'SELECT 1 FROM seerr_requests WHERE plex_user_id = ? AND rating_key = ?'
    )
    .get(plexUserId, ratingKey);
  return !!row;
}

/** Mark a single item "OK to delete" for this user. True if newly inserted. */
export function addDelete(
  plexUserId: string,
  ratingKey: string,
  releaseMode: ReleaseMode = 'remove_title'
): boolean {
  const info = getDb()
    .prepare(
      `INSERT INTO user_deletes (plex_user_id, rating_key, marked_at, release_mode)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(plex_user_id, rating_key) DO UPDATE SET
         release_mode = excluded.release_mode, marked_at = excluded.marked_at
       WHERE user_deletes.release_mode <> excluded.release_mode`
    )
    .run(plexUserId, ratingKey, now(), releaseMode);
  return info.changes > 0;
}

/** Clear this user's "OK to delete" mark. True if a row was removed. */
export function removeDelete(plexUserId: string, ratingKey: string): boolean {
  const info = getDb()
    .prepare(
      'DELETE FROM user_deletes WHERE plex_user_id = ? AND rating_key = ?'
    )
    .run(plexUserId, ratingKey);
  return info.changes > 0;
}

/**
 * Set this user's "OK to delete" AND clear their keep / "don't care" for the
 * item, atomically. The isRequestedByUser gate belongs to the route, before
 * this runs. True if newly marked.
 */
export function applyDelete(
  plexUserId: string,
  ratingKey: string,
  releaseMode: ReleaseMode = 'remove_title'
): boolean {
  const db = getDb();
  return db.transaction(() => {
    const info = db
      .prepare(
        `INSERT INTO user_deletes (plex_user_id, rating_key, marked_at, release_mode)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(plex_user_id, rating_key) DO UPDATE SET
           release_mode = excluded.release_mode, marked_at = excluded.marked_at
         WHERE user_deletes.release_mode <> excluded.release_mode`
      )
      .run(plexUserId, ratingKey, now(), releaseMode);
    db.prepare('DELETE FROM keeps WHERE plex_user_id = ? AND rating_key = ?').run(
      plexUserId,
      ratingKey
    );
    db.prepare('DELETE FROM user_skips WHERE plex_user_id = ? AND rating_key = ?').run(
      plexUserId,
      ratingKey
    );
    return info.changes > 0;
  })();
}

export function getReleaseMode(
  plexUserId: string,
  ratingKey: string
): ReleaseMode | null {
  const row = getDb()
    .prepare(
      'SELECT release_mode FROM user_deletes WHERE plex_user_id = ? AND rating_key = ?'
    )
    .get(plexUserId, ratingKey) as { release_mode: ReleaseMode } | undefined;
  return row?.release_mode ?? null;
}

/** Whether this user has marked an item "OK to delete". */
export function isMarkedForDelete(
  plexUserId: string,
  ratingKey: string
): boolean {
  const row = getDb()
    .prepare(
      'SELECT 1 FROM user_deletes WHERE plex_user_id = ? AND rating_key = ?'
    )
    .get(plexUserId, ratingKey);
  return !!row;
}

// ---------------------------------------------------------------------------
// Feed (the home keep-loop)
// ---------------------------------------------------------------------------

export interface FeedOptions {
  /**
   * Limit the feed to a single Plex library (section id). Omitted → a mix across
   * all libraries, weighted toward large series with a few movies guaranteed.
   * Libraries are whatever Plex reports — nothing is hardcoded by category.
   */
  sectionId?: string;
  /** Limit the feed to titles this user requested via Seerr. */
  requestedByMe?: boolean;
  /** Override the reserved movie count for the mixed (all-libraries) feed. */
  reserveMovies?: number;
}

/**
 * Base eligibility: present, not globally kept, and not already decided by this
 * user (skipped "don't care" or marked "OK to delete" — both mean they're done
 * with it, so it shouldn't roll back into their feed).
 */
const FEED_ELIGIBILITY = `m.removed = 0
  AND m.rating_key NOT IN (SELECT rating_key FROM keeps)
  AND m.rating_key NOT IN (
    SELECT rating_key FROM user_skips WHERE plex_user_id = @uid
  )
  AND m.rating_key NOT IN (
    SELECT rating_key FROM user_deletes WHERE plex_user_id = @uid
  )`;

/** A SQLite expression mapping random() (int64) to a (0,1) uniform. */
const RAND_UNIT =
  '((random() + 9223372036854775808.0) / 18446744073709551615.0)';

/**
 * Feed for the home keep-loop. With a `sectionId` it returns a size-weighted
 * batch from that one Plex library; otherwise a screen-fill mix across all
 * libraries, weighted toward large series but with a guaranteed few movies.
 * ("Largest overall" is served by the route via largestItems.)
 */
export function getFeed(
  plexUserId: string,
  limit: number,
  opts: FeedOptions = {}
): MediaItem[] {
  if (opts.sectionId) {
    return weightedPull(
      plexUserId,
      { sectionId: opts.sectionId, requestedByMe: opts.requestedByMe },
      limit,
      []
    );
  }
  return getFeedAll(plexUserId, limit, opts);
}

/**
 * Pull eligible items size-weighted (Efraimidis–Spirakis), restricted either to
 * a library_kind (used to guarantee some movies in the mix) or to one Plex
 * section. library_kind is Plex's own section type, not an invented category.
 */
function weightedPull(
  plexUserId: string,
  filter: { libraryKind?: LibraryKind; sectionId?: string; requestedByMe?: boolean },
  limit: number,
  excludeKeys: string[]
): MediaItem[] {
  if (limit <= 0) return [];
  const params: Record<string, unknown> = { uid: plexUserId, limit };
  const clauses: string[] = [];
  if (filter.libraryKind) {
    clauses.push('m.library_kind = @libraryKind');
    params.libraryKind = filter.libraryKind;
  }
  if (filter.sectionId) {
    clauses.push('m.section_id = @sectionId');
    params.sectionId = filter.sectionId;
  }
  if (filter.requestedByMe) {
    clauses.push(
      `EXISTS (SELECT 1 FROM seerr_requests sr
               WHERE sr.rating_key = m.rating_key AND sr.plex_user_id = @uid)`
    );
  }
  excludeKeys.forEach((k, i) => (params[`ex${i}`] = k));
  if (excludeKeys.length) {
    clauses.push(
      `m.rating_key NOT IN (${excludeKeys.map((_, i) => `@ex${i}`).join(', ')})`
    );
  }
  const extra = clauses.length ? `AND ${clauses.join(' AND ')}` : '';
  return getDb()
    .prepare(
      `WITH elig AS (
         SELECT m.* FROM media_items m
         WHERE ${FEED_ELIGIBILITY} ${extra}
       ),
       stats AS (SELECT AVG(size_bytes) AS avg_size FROM elig)
       SELECT e.* FROM elig e, stats s
       ORDER BY pow(
         ${RAND_UNIT},
         1.0 / MAX(CAST(e.size_bytes AS REAL) / NULLIF(s.avg_size, 0), 0.01)
       ) DESC
       LIMIT @limit`
    )
    .all(params) as MediaItem[];
}

/** Mixed feed: a few movies guaranteed, the rest big-series-weighted shows. */
function getFeedAll(
  plexUserId: string,
  limit: number,
  opts: FeedOptions
): MediaItem[] {
  const reserveMovies =
    opts.reserveMovies ??
    Math.max(FEED_MOVIE_RESERVE_MIN, Math.ceil(limit * FEED_MOVIE_RESERVE_RATIO));

  const movies = weightedPull(
    plexUserId,
    { libraryKind: 'movie', requestedByMe: opts.requestedByMe },
    Math.min(reserveMovies, limit),
    []
  );
  const shows = weightedPull(
    plexUserId,
    { libraryKind: 'show', requestedByMe: opts.requestedByMe },
    limit - movies.length,
    []
  );

  let combined = [...movies, ...shows];
  if (combined.length < limit) {
    // Shows ran short — backfill with more movies we haven't used.
    const used = combined.map((m) => m.rating_key);
    combined = combined.concat(
      weightedPull(
        plexUserId,
        { libraryKind: 'movie', requestedByMe: opts.requestedByMe },
        limit - combined.length,
        used
      )
    );
  }

  // Shuffle so the reserved movies aren't always first. Fisher–Yates.
  for (let i = combined.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [combined[i], combined[j]] = [combined[j], combined[i]];
  }
  return combined.slice(0, limit);
}

/** How many items remain for this user to triage (not kept, not skipped). */
export function countFeedRemaining(
  plexUserId: string,
  opts: { sectionId?: string; requestedByMe?: boolean } = {}
): number {
  const params: Record<string, unknown> = { uid: plexUserId };
  const clauses: string[] = [];
  if (opts.sectionId) {
    clauses.push('m.section_id = @sectionId');
    params.sectionId = opts.sectionId;
  }
  if (opts.requestedByMe) {
    clauses.push(
      `EXISTS (SELECT 1 FROM seerr_requests sr
               WHERE sr.rating_key = m.rating_key AND sr.plex_user_id = @uid)`
    );
  }
  const extra = clauses.length ? ` AND ${clauses.join(' AND ')}` : '';
  const row = getDb()
    .prepare(
      `SELECT COUNT(*) AS n FROM media_items m
       WHERE ${FEED_ELIGIBILITY}${extra}`
    )
    .get(params) as { n: number };
  return row.n;
}

// ---------------------------------------------------------------------------
// Library browse / search
// ---------------------------------------------------------------------------

export type LibrarySort =
  | 'size'
  | 'title'
  | 'added'
  | 'year'
  | 'library'
  | 'quality'
  | 'tags'
  | 'status'
  | 'watched';
export type SortDir = 'asc' | 'desc';
export type KeptFilter = 'all' | 'kept' | 'unkept';
export type SkipFilter = 'all' | 'skipped' | 'unskipped';
export type DeleteFilter = 'all' | 'deletedByMe' | 'deletedAny';
/** Combinable Browse "Status" buckets (per-user decision states), OR'd together. */
export type StateBucket =
  | 'keptByMe'
  | 'keptOther'
  | 'dontcare'
  | 'okDeleteMine'
  | 'okDeleteAny'
  | 'undecided';
/** Per-user "have you watched it" filter (recency windows use last_watched). */
export type WatchFilter =
  | 'all'
  | 'watched'
  | 'unwatched'
  | 'unwatchedAny'
  | 'recent30'
  | 'recent60'
  | 'recent90'
  | 'stale90';

export interface LibraryQuery {
  plexUserId: string; // required for the per-user "don't care" flag + filter
  /** Restrict to these Plex libraries (section ids). Empty/omitted = all. */
  sectionIds?: string[];
  search?: string;
  sort?: LibrarySort;
  dir?: SortDir;
  /** Legacy convenience: same as keptFilter='unkept'. */
  hideKept?: boolean;
  keptFilter?: KeptFilter;
  /** Restrict to titles THIS user personally keeps (vs `keptFilter` = anyone). */
  keptByMeOnly?: boolean;
  skipFilter?: SkipFilter;
  /**
   * "OK to delete" filter. `deletedByMe` = items THIS user marked; `deletedAny`
   * = items anyone marked (the "released by someone" view). Default 'all'.
   */
  deleteFilter?: DeleteFilter;
  /** Combinable "Status" buckets, OR'd together (empty/omitted = no filter). The
   *  Browse Status multi-select drives this; supersedes kept/skip/delete filters. */
  stateBuckets?: StateBucket[];
  /** Filter by THIS user's watch history (default 'all'). */
  watchFilter?: WatchFilter;
  /** Sonarr/Radarr filters (match arr_items). Each restricts to arr-matched rows.
   *  All are multi-value "any of"; empty/omitted = no filter. */
  sources?: string[]; // 'sonarr' | 'radarr'
  instanceIds?: string[];
  tags?: string[];
  qualities?: string[];
  statuses?: string[];
  /** Subset of ['monitored','unmonitored']; both or neither = no filter. */
  monitored?: ArrMonitored[];
  /** Whether the title exists in any connected Sonarr/Radarr. */
  matchFilter?: 'all' | 'matched' | 'unmatched';
  /** Only arr-matched titles whose Plex vs arr sizes diverge materially. */
  sizeMismatch?: boolean;
  /**
   * Restrict to these rating keys (e.g. Seerr "requested by me"). `null`/omitted
   * = no restriction; an empty array = match nothing.
   */
  requestedKeys?: string[] | null;
  limit: number;
  offset: number;
}

const sortColumn: Record<LibrarySort, string> = {
  size: 'm.size_bytes',
  title: 'm.title COLLATE NOCASE',
  added: 'm.added_at',
  year: 'm.year',
  library: 'm.section_id', // groups same-library rows together
  quality: 'a.quality COLLATE NOCASE',
  tags: 'a.tags COLLATE NOCASE', // raw JSON; roughly groups by first tag
  status: 'a.status COLLATE NOCASE',
  watched: '(wh.rating_key IS NOT NULL)',
};

/** A media row joined with its kept status. */
export interface MediaWithKeep extends MediaItem {
  kept: number; // anyone keeps it (protected)
  kept_by_me: number; // this user keeps it
}

/** A library row: kept status + this user's "don't care" + "watched" state,
 *  plus Sonarr/Radarr metadata (null when the title isn't arr-matched). */
export interface LibraryRow extends MediaWithKeep {
  skipped: number;
  watched: number; // this user has watched it (any plays)
  requested_by_me: number; // this user requested it on Seerr (gates OK-to-delete)
  marked_for_delete_by_me: number; // this user marked it "OK to delete"
  release_mode_by_me: ReleaseMode | null;
  marked_for_delete_any: number; // anyone marked it "OK to delete" (no identity)
  arr_source: string | null;
  arr_instance_name: string | null;
  arr_monitored: number | null;
  arr_status: string | null;
  arr_quality: string | null;
  arr_quality_kind: string | null;
  arr_tags: string | null; // JSON array string, or null
  arr_size_bytes: number | null;
}

export function queryLibrary(q: LibraryQuery): LibraryRow[] {
  const where: string[] = ['m.removed = 0'];
  const params: Record<string, unknown> = {
    uid: q.plexUserId,
    limit: q.limit,
    offset: q.offset,
  };
  if (q.sectionIds && q.sectionIds.length > 0) {
    const named = q.sectionIds.map((_, i) => `@sec${i}`);
    q.sectionIds.forEach((id, i) => (params[`sec${i}`] = id));
    where.push(`m.section_id IN (${named.join(', ')})`);
  }
  if (q.search && q.search.trim()) {
    where.push('m.title LIKE @search COLLATE NOCASE');
    params.search = `%${q.search.trim()}%`;
  }

  const keptExists =
    'EXISTS (SELECT 1 FROM keeps k WHERE k.rating_key = m.rating_key)';
  const keptFilter: KeptFilter = q.hideKept ? 'unkept' : q.keptFilter ?? 'all';
  if (keptFilter === 'kept') where.push(keptExists);
  else if (keptFilter === 'unkept') where.push(`NOT ${keptExists}`);
  // "Kept by you" — only titles this user personally keeps (subset of kept).
  if (q.keptByMeOnly) where.push('km.rating_key IS NOT NULL');

  const skipFilter: SkipFilter = q.skipFilter ?? 'all';
  if (skipFilter === 'skipped') where.push('s.rating_key IS NOT NULL');
  else if (skipFilter === 'unskipped') where.push('s.rating_key IS NULL');

  // "OK to delete" filter. By-me uses this user's mark (the LEFT JOIN); by-anyone
  // uses an EXISTS so it stays identity-free.
  const deletedAnyExists =
    'EXISTS (SELECT 1 FROM user_deletes d WHERE d.rating_key = m.rating_key)';
  const deleteFilter: DeleteFilter = q.deleteFilter ?? 'all';
  if (deleteFilter === 'deletedByMe') where.push('ud.rating_key IS NOT NULL');
  else if (deleteFilter === 'deletedAny') where.push(deletedAnyExists);
  // "Undecided" (unkept + unskipped) means this user hasn't decided anything, so
  // also exclude their own "OK to delete" marks.
  if (keptFilter === 'unkept' && skipFilter === 'unskipped') {
    where.push('ud.rating_key IS NULL');
  }

  // Combinable "Status" buckets (the Browse Status multi-select): OR the selected
  // per-user decision states. Empty/omitted = no filter (All).
  if (q.stateBuckets && q.stateBuckets.length) {
    const cond: Record<StateBucket, string> = {
      keptByMe: 'km.rating_key IS NOT NULL',
      keptOther: `(${keptExists}) AND km.rating_key IS NULL`,
      dontcare: 's.rating_key IS NOT NULL',
      okDeleteMine: 'ud.rating_key IS NOT NULL',
      okDeleteAny: deletedAnyExists,
      undecided: `NOT (${keptExists}) AND s.rating_key IS NULL AND ud.rating_key IS NULL`,
    };
    const parts = q.stateBuckets
      .filter((b) => cond[b])
      .map((b) => `(${cond[b]})`);
    if (parts.length) where.push(`(${parts.join(' OR ')})`);
  }

  // Watch filter (this user's history). Recency uses last_watched (epoch seconds).
  const watchFilter: WatchFilter = q.watchFilter ?? 'all';
  const sinceDays = (d: number) => now() - d * 86400;
  if (watchFilter === 'watched') where.push('wh.rating_key IS NOT NULL');
  else if (watchFilter === 'unwatched') where.push('wh.rating_key IS NULL');
  else if (watchFilter === 'unwatchedAny') {
    // Never watched by ANYONE on the server (not just this user).
    where.push(
      'NOT EXISTS (SELECT 1 FROM watch_history w WHERE w.rating_key = m.rating_key)'
    );
  } else if (watchFilter === 'recent30' || watchFilter === 'recent60' || watchFilter === 'recent90') {
    const days = watchFilter === 'recent30' ? 30 : watchFilter === 'recent60' ? 60 : 90;
    params.watchCutoff = sinceDays(days);
    where.push('wh.last_watched >= @watchCutoff');
  } else if (watchFilter === 'stale90') {
    params.watchCutoff = sinceDays(90);
    where.push('(wh.rating_key IS NULL OR wh.last_watched < @watchCutoff)');
  }

  // Sonarr/Radarr filters (reference arr_items via the LEFT JOIN below). Each is
  // multi-value "any of" and implicitly restricts to arr-matched titles. A helper
  // emits `col IN (@p0,@p1,…)` with uniquely-named params.
  const inClause = (col: string, vals: string[], prefix: string) => {
    const named = vals.map((_, i) => `@${prefix}${i}`);
    vals.forEach((v, i) => (params[`${prefix}${i}`] = v));
    where.push(`${col} IN (${named.join(', ')})`);
  };
  if (q.sources && q.sources.length) inClause('a.source', q.sources, 'src');
  if (q.instanceIds && q.instanceIds.length) inClause('a.instance_id', q.instanceIds, 'inst');
  if (q.qualities && q.qualities.length) inClause('a.quality', q.qualities, 'ql');
  if (q.statuses && q.statuses.length) inClause('a.status', q.statuses, 'st');
  if (q.matchFilter === 'matched') where.push('a.rating_key IS NOT NULL');
  else if (q.matchFilter === 'unmatched') where.push('a.rating_key IS NULL');
  if (q.sizeMismatch) {
    // Flag arr-matched titles whose Plex vs arr size differ by >10% AND >1 GB.
    where.push(
      `a.rating_key IS NOT NULL AND a.arr_size_bytes IS NOT NULL
       AND ABS(m.size_bytes - a.arr_size_bytes) > 1073741824
       AND ABS(m.size_bytes - a.arr_size_bytes) > 0.1 * m.size_bytes`
    );
  }
  if (q.tags && q.tags.length) {
    const named = q.tags.map((_, i) => `@tg${i}`);
    q.tags.forEach((t, i) => (params[`tg${i}`] = t));
    where.push(
      `EXISTS (SELECT 1 FROM json_each(COALESCE(a.tags, '[]')) WHERE value IN (${named.join(', ')}))`
    );
  }
  // Monitored: filter only when exactly one of the two is chosen.
  const mon = q.monitored ?? [];
  if (mon.length === 1) where.push(`a.monitored = ${mon[0] === 'monitored' ? 1 : 0}`);

  if (q.requestedKeys != null) {
    if (q.requestedKeys.length === 0) {
      where.push('1 = 0'); // requested-by-me with nothing requested → no rows
    } else {
      const named = q.requestedKeys.map((_, i) => `@req${i}`);
      q.requestedKeys.forEach((k, i) => (params[`req${i}`] = k));
      where.push(`m.rating_key IN (${named.join(', ')})`);
    }
  }

  const col = sortColumn[q.sort ?? 'size'];
  const dir = q.dir === 'asc' ? 'ASC' : 'DESC';
  // NULLs last regardless of direction; stable title tiebreak.
  const order = `${col} ${dir} NULLS LAST, m.title COLLATE NOCASE ASC`;

  return getDb()
    .prepare(
      `SELECT m.*, ${keptExists} AS kept,
              (km.rating_key IS NOT NULL) AS kept_by_me,
              (s.rating_key IS NOT NULL) AS skipped,
              (wh.rating_key IS NOT NULL) AS watched,
              (sr.rating_key IS NOT NULL) AS requested_by_me,
              (ud.rating_key IS NOT NULL) AS marked_for_delete_by_me,
              ud.release_mode AS release_mode_by_me,
              ${deletedAnyExists} AS marked_for_delete_any,
              a.source AS arr_source, a.instance_name AS arr_instance_name,
              a.monitored AS arr_monitored, a.status AS arr_status,
              a.quality AS arr_quality, a.quality_kind AS arr_quality_kind,
              a.tags AS arr_tags, a.arr_size_bytes AS arr_size_bytes
       FROM media_items m
       LEFT JOIN keeps km
         ON km.rating_key = m.rating_key AND km.plex_user_id = @uid
       LEFT JOIN user_skips s
         ON s.rating_key = m.rating_key AND s.plex_user_id = @uid
       LEFT JOIN user_deletes ud
         ON ud.rating_key = m.rating_key AND ud.plex_user_id = @uid
       LEFT JOIN seerr_requests sr
         ON sr.rating_key = m.rating_key AND sr.plex_user_id = @uid
       LEFT JOIN watch_history wh
         ON wh.rating_key = m.rating_key AND wh.plex_user_id = @uid
       LEFT JOIN arr_items a ON a.rating_key = m.rating_key
       WHERE ${where.join(' AND ')}
       ORDER BY ${order}
       LIMIT @limit OFFSET @offset`
    )
    .all(params) as LibraryRow[];
}

// ---------------------------------------------------------------------------
// Search (typeahead + results page)
// ---------------------------------------------------------------------------

export interface SearchRow extends MediaItem {
  kept: number;
  kept_by_me: number;
  skipped: number;
  watched: number;
  requested_by_me: number;
  marked_for_delete_by_me: number;
  release_mode_by_me: ReleaseMode | null;
  marked_for_delete_any: number;
  score: number;
}

/**
 * Relevance search over titles, approximating the "partial match, best first,
 * live as you type" feel of Plex/Seerr (local index, no spell-check). Tiered
 * scoring: exact > prefix > word-start > substring, plus a per-token bonus.
 * Every whitespace token must appear (AND), so "lego batman" excludes a plain
 * "Batman". Returns kept + this user's "don't care" state for the UI.
 */
export function searchMedia(params: {
  query: string;
  plexUserId: string;
  limit: number;
  offset: number;
}): SearchRow[] {
  const q = params.query.trim();
  const tokens = q.split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return [];

  const sqlParams: Record<string, unknown> = {
    uid: params.plexUserId,
    limit: params.limit,
    offset: params.offset,
    qExact: q,
    qPrefix: `${q}%`,
    qWord: `% ${q}%`,
    qSub: `%${q}%`,
  };

  const tokenWhere: string[] = [];
  const tokenScore: string[] = [];
  tokens.forEach((t, i) => {
    sqlParams[`tok${i}`] = `%${t}%`;
    tokenWhere.push(`m.title LIKE @tok${i} COLLATE NOCASE`);
    tokenScore.push(
      `CASE WHEN m.title LIKE @tok${i} COLLATE NOCASE THEN 10 ELSE 0 END`
    );
  });

  const score = `(
      CASE WHEN m.title = @qExact COLLATE NOCASE THEN 1000 ELSE 0 END
    + CASE WHEN m.title LIKE @qPrefix COLLATE NOCASE THEN 200 ELSE 0 END
    + CASE WHEN (' ' || m.title) LIKE @qWord COLLATE NOCASE THEN 80 ELSE 0 END
    + CASE WHEN m.title LIKE @qSub COLLATE NOCASE THEN 30 ELSE 0 END
    + ${tokenScore.join(' + ')}
  )`;

  return getDb()
    .prepare(
      `SELECT m.*,
              EXISTS (SELECT 1 FROM keeps k WHERE k.rating_key = m.rating_key) AS kept,
              (km.rating_key IS NOT NULL) AS kept_by_me,
              (s.rating_key IS NOT NULL) AS skipped,
              (wh.rating_key IS NOT NULL) AS watched,
              (sr.rating_key IS NOT NULL) AS requested_by_me,
              (ud.rating_key IS NOT NULL) AS marked_for_delete_by_me,
              ud.release_mode AS release_mode_by_me,
              EXISTS (SELECT 1 FROM user_deletes d WHERE d.rating_key = m.rating_key) AS marked_for_delete_any,
              ${score} AS score
       FROM media_items m
       LEFT JOIN keeps km
         ON km.rating_key = m.rating_key AND km.plex_user_id = @uid
       LEFT JOIN user_skips s
         ON s.rating_key = m.rating_key AND s.plex_user_id = @uid
       LEFT JOIN user_deletes ud
         ON ud.rating_key = m.rating_key AND ud.plex_user_id = @uid
       LEFT JOIN seerr_requests sr
         ON sr.rating_key = m.rating_key AND sr.plex_user_id = @uid
       LEFT JOIN watch_history wh
         ON wh.rating_key = m.rating_key AND wh.plex_user_id = @uid
       WHERE m.removed = 0 AND ${tokenWhere.join(' AND ')}
       ORDER BY score DESC, m.size_bytes DESC, m.title COLLATE NOCASE ASC
       LIMIT @limit OFFSET @offset`
    )
    .all(sqlParams) as SearchRow[];
}

// ---------------------------------------------------------------------------
// Big-picture stats
// ---------------------------------------------------------------------------

/** Largest items overall (kept or not), with kept flags for this user. */
export function largestItems(
  limit: number,
  offset: number,
  plexUserId: string,
  requestedByMeOnly = false
): MediaWithKeep[] {
  return getDb()
    .prepare(
      `SELECT m.*,
              EXISTS (SELECT 1 FROM keeps k WHERE k.rating_key = m.rating_key) AS kept,
              (km.rating_key IS NOT NULL) AS kept_by_me
       FROM media_items m
       LEFT JOIN keeps km
         ON km.rating_key = m.rating_key AND km.plex_user_id = @uid
       WHERE m.removed = 0
         AND (@requestedByMeOnly = 0 OR EXISTS (
           SELECT 1 FROM seerr_requests sr
           WHERE sr.rating_key = m.rating_key AND sr.plex_user_id = @uid
         ))
       ORDER BY m.size_bytes DESC
       LIMIT @limit OFFSET @offset`
    )
    .all({ uid: plexUserId, requestedByMeOnly: requestedByMeOnly ? 1 : 0, limit, offset }) as MediaWithKeep[];
}

/** Reclaimable items: NOT kept by anyone, largest first. */
export function reclaimableItems(limit: number, offset: number): MediaItem[] {
  return getDb()
    .prepare(
      `SELECT m.* FROM media_items m
       WHERE m.removed = 0
         AND m.rating_key NOT IN (SELECT rating_key FROM keeps)
       ORDER BY m.size_bytes DESC
       LIMIT ? OFFSET ?`
    )
    .all(limit, offset) as MediaItem[];
}

/** Raw, explainable signals for one Smart Reclaim Queue candidate. */
export interface ReclaimQueueRow extends MediaItem {
  skipped: number;
  marked_for_delete_by_me: number;
  marked_for_delete_any: number;
  last_watched_any: number | null;
  arr_status: string | null;
  arr_size_bytes: number | null;
  size_points: number;
  delete_points: number;
  watch_points: number;
  status_points: number;
  mismatch_points: number;
  score: number;
  total_items: number;
  total_bytes: number;
  total_strong: number;
}

/**
 * Titles protected by nobody, ranked by transparent reclaim signals. Optional
 * integrations only contribute when configured; a missing source is neutral.
 */
export function queryReclaimQueue(q: {
  plexUserId: string;
  sectionIds?: string[];
  minScore?: number;
  watchAvailable: boolean;
  arrAvailable: boolean;
  limit: number;
  offset: number;
}): ReclaimQueueRow[] {
  const params: Record<string, unknown> = {
    uid: q.plexUserId,
    now: now(),
    minScore: Math.max(0, Math.min(100, q.minScore ?? 0)),
    limit: q.limit,
    offset: q.offset,
    watchAvailable: q.watchAvailable ? 1 : 0,
    arrAvailable: q.arrAvailable ? 1 : 0,
  };
  let sectionSql = '';
  if (q.sectionIds?.length) {
    const named = q.sectionIds.map((_, i) => `@rqSec${i}`);
    q.sectionIds.forEach((id, i) => (params[`rqSec${i}`] = id));
    sectionSql = `AND m.section_id IN (${named.join(', ')})`;
  }

  return getDb()
    .prepare(
      `WITH signals AS (
         SELECT m.*,
                (s.rating_key IS NOT NULL) AS skipped,
                (ud.rating_key IS NOT NULL) AS marked_for_delete_by_me,
                EXISTS (SELECT 1 FROM user_deletes d WHERE d.rating_key = m.rating_key)
                  AS marked_for_delete_any,
                (SELECT MAX(w.last_watched) FROM watch_history w
                  WHERE w.rating_key = m.rating_key) AS last_watched_any,
                a.status AS arr_status, a.arr_size_bytes AS arr_size_bytes,
                CASE
                  WHEN m.size_bytes >= 107374182400 THEN 30
                  WHEN m.size_bytes >= 53687091200 THEN 25
                  WHEN m.size_bytes >= 21474836480 THEN 20
                  WHEN m.size_bytes >= 10737418240 THEN 15
                  WHEN m.size_bytes >= 5368709120 THEN 10
                  ELSE 5
                END AS size_points,
                CASE WHEN EXISTS (
                  SELECT 1 FROM user_deletes d WHERE d.rating_key = m.rating_key
                ) THEN 30 ELSE 0 END AS delete_points,
                CASE
                  WHEN @watchAvailable = 0 THEN 0
                  WHEN NOT EXISTS (
                    SELECT 1 FROM watch_history w WHERE w.rating_key = m.rating_key
                  ) THEN 25
                  WHEN (SELECT MAX(w.last_watched) FROM watch_history w
                        WHERE w.rating_key = m.rating_key) < @now - 31536000 THEN 15
                  WHEN (SELECT MAX(w.last_watched) FROM watch_history w
                        WHERE w.rating_key = m.rating_key) < @now - 15552000 THEN 10
                  WHEN (SELECT MAX(w.last_watched) FROM watch_history w
                        WHERE w.rating_key = m.rating_key) < @now - 7776000 THEN 5
                  ELSE 0
                END AS watch_points,
                CASE WHEN @arrAvailable = 1 AND LOWER(COALESCE(a.status, ''))
                  IN ('ended', 'released', 'deleted') THEN 10 ELSE 0 END AS status_points,
                CASE WHEN @arrAvailable = 1 AND a.arr_size_bytes IS NOT NULL
                  AND ABS(m.size_bytes - a.arr_size_bytes) > 1073741824
                  AND ABS(m.size_bytes - a.arr_size_bytes) > 0.1 * m.size_bytes
                  THEN 5 ELSE 0 END AS mismatch_points
         FROM media_items m
         LEFT JOIN user_skips s
           ON s.rating_key = m.rating_key AND s.plex_user_id = @uid
         LEFT JOIN user_deletes ud
           ON ud.rating_key = m.rating_key AND ud.plex_user_id = @uid
         LEFT JOIN arr_items a ON a.rating_key = m.rating_key
         WHERE m.removed = 0
           AND NOT EXISTS (SELECT 1 FROM keeps k WHERE k.rating_key = m.rating_key)
           ${sectionSql}
       ), scored AS (
         SELECT *, size_points + delete_points + watch_points + status_points
                   + mismatch_points AS score
         FROM signals
       ), filtered AS (
         SELECT * FROM scored WHERE score >= @minScore
       )
       SELECT *, COUNT(*) OVER () AS total_items,
                 COALESCE(SUM(size_bytes) OVER (), 0) AS total_bytes,
                 COALESCE(SUM(CASE WHEN score >= 70 THEN 1 ELSE 0 END) OVER (), 0)
                   AS total_strong
       FROM filtered
       ORDER BY score DESC, size_bytes DESC, title COLLATE NOCASE ASC, rating_key ASC
       LIMIT @limit OFFSET @offset`
    )
    .all(params) as ReclaimQueueRow[];
}

// ---------------------------------------------------------------------------
// Cleanup Campaigns (immutable candidate snapshots + household reviews)
// ---------------------------------------------------------------------------

interface CampaignRow {
  id: number;
  name: string;
  target_bytes: number;
  deadline_at: number;
  grace_period_days: number;
  min_score: number;
  status: 'active' | 'closed';
  created_by: string;
  created_at: number;
  closed_at: number | null;
  planned_items: number;
  planned_bytes: number;
  reviewed_items: number;
  reviewed_bytes: number;
  released_items: number;
  released_bytes: number;
  protected_items: number;
  protected_bytes: number;
}

const CAMPAIGN_SUMMARY_SQL = `
  SELECT c.*,
         COUNT(ci.rating_key) AS planned_items,
         COALESCE(SUM(ci.size_bytes), 0) AS planned_bytes,
         COALESCE(SUM(CASE WHEN EXISTS (
           SELECT 1 FROM cleanup_campaign_reviews cr
           WHERE cr.campaign_id = ci.campaign_id AND cr.rating_key = ci.rating_key
         ) THEN 1 ELSE 0 END), 0) AS reviewed_items,
         COALESCE(SUM(CASE WHEN EXISTS (
           SELECT 1 FROM cleanup_campaign_reviews cr
           WHERE cr.campaign_id = ci.campaign_id AND cr.rating_key = ci.rating_key
         ) THEN ci.size_bytes ELSE 0 END), 0) AS reviewed_bytes,
         COALESCE(SUM(CASE WHEN EXISTS (
           SELECT 1 FROM cleanup_campaign_reviews cr
           WHERE cr.campaign_id = ci.campaign_id AND cr.rating_key = ci.rating_key
         ) AND NOT EXISTS (
           SELECT 1 FROM keeps k WHERE k.rating_key = ci.rating_key
         ) THEN 1 ELSE 0 END), 0) AS released_items,
         COALESCE(SUM(CASE WHEN EXISTS (
           SELECT 1 FROM cleanup_campaign_reviews cr
           WHERE cr.campaign_id = ci.campaign_id AND cr.rating_key = ci.rating_key
         ) AND NOT EXISTS (
           SELECT 1 FROM keeps k WHERE k.rating_key = ci.rating_key
         ) THEN ci.size_bytes ELSE 0 END), 0) AS released_bytes,
         COALESCE(SUM(CASE WHEN EXISTS (
           SELECT 1 FROM keeps k WHERE k.rating_key = ci.rating_key
         ) THEN 1 ELSE 0 END), 0) AS protected_items,
         COALESCE(SUM(CASE WHEN EXISTS (
           SELECT 1 FROM keeps k WHERE k.rating_key = ci.rating_key
         ) THEN ci.size_bytes ELSE 0 END), 0) AS protected_bytes
  FROM cleanup_campaigns c
  LEFT JOIN cleanup_campaign_items ci ON ci.campaign_id = c.id`;

function toCampaignSummary(r: CampaignRow): CleanupCampaignSummary {
  const graceEndsAt = r.deadline_at + r.grace_period_days * 86400;
  return {
    id: r.id,
    name: r.name,
    targetBytes: r.target_bytes,
    deadlineAt: r.deadline_at,
    gracePeriodDays: r.grace_period_days,
    graceEndsAt,
    minScore: r.min_score,
    status: r.status,
    createdBy: r.created_by,
    createdAt: r.created_at,
    closedAt: r.closed_at,
    plannedItems: r.planned_items,
    plannedBytes: r.planned_bytes,
    reviewedItems: r.reviewed_items,
    reviewedBytes: r.reviewed_bytes,
    releasedItems: r.released_items,
    releasedBytes: r.released_bytes,
    protectedItems: r.protected_items,
    protectedBytes: r.protected_bytes,
    targetReached: r.released_bytes >= r.target_bytes,
  };
}

export function listCleanupCampaigns(): CleanupCampaignSummary[] {
  const rows = getDb()
    .prepare(`${CAMPAIGN_SUMMARY_SQL}
      GROUP BY c.id
      ORDER BY CASE c.status WHEN 'active' THEN 0 ELSE 1 END,
               c.deadline_at ASC, c.created_at DESC, c.id DESC`)
    .all() as CampaignRow[];
  return rows.map(toCampaignSummary);
}

export function getCleanupCampaign(id: number): CleanupCampaignSummary | null {
  const row = getDb()
    .prepare(`${CAMPAIGN_SUMMARY_SQL} WHERE c.id = ? GROUP BY c.id`)
    .get(id) as CampaignRow | undefined;
  return row ? toCampaignSummary(row) : null;
}

export class CleanupCampaignHasNoCandidatesError extends Error {
  constructor() {
    super('No Smart Reclaim candidates match this campaign.');
    this.name = 'CleanupCampaignHasNoCandidatesError';
  }
}

export function createCleanupCampaign(input: {
  name: string;
  targetBytes: number;
  deadlineAt: number;
  gracePeriodDays: number;
  minScore: number;
  createdBy: string;
  watchAvailable: boolean;
  arrAvailable: boolean;
  sectionIds?: string[];
}): CleanupCampaignSummary {
  const db = getDb();
  const createdAt = now();
  const result = db.transaction(() => {
    const inserted = db.prepare(
      `INSERT INTO cleanup_campaigns
       (name, target_bytes, deadline_at, grace_period_days, min_score, created_by, created_at)
       VALUES (@name, @targetBytes, @deadlineAt, @gracePeriodDays, @minScore, @createdBy, @createdAt)`
    ).run({ ...input, createdAt });
    const id = Number(inserted.lastInsertRowid);
    // Snapshot every matching row in deterministic score order. Querying with a
    // very high limit is intentional: campaigns are complete plans, not pages.
    const rows = queryReclaimQueue({
      plexUserId: input.createdBy,
      sectionIds: input.sectionIds,
      minScore: input.minScore,
      watchAvailable: input.watchAvailable,
      arrAvailable: input.arrAvailable,
      limit: 1_000_000,
      offset: 0,
    });
    if (rows.length === 0) throw new CleanupCampaignHasNoCandidatesError();
    const add = db.prepare(
      `INSERT INTO cleanup_campaign_items
       (campaign_id, rating_key, section_id, library_kind, title, year, thumb,
        size_bytes, score, reasons_json, rank)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    rows.forEach((r, index) => {
      const reasons = campaignReasons(r);
      add.run(
        id, r.rating_key, r.section_id, r.library_kind, r.title, r.year, r.thumb,
        r.size_bytes, r.score, JSON.stringify(reasons), index + 1
      );
    });
    return id;
  })();
  return getCleanupCampaign(result)!;
}

function campaignReasons(r: ReclaimQueueRow) {
  return [
    { code: 'size', label: 'Size on disk', points: r.size_points },
    r.delete_points ? { code: 'released', label: 'Requester marked OK to delete', points: r.delete_points } : null,
    r.watch_points === 25 ? { code: 'never-watched', label: 'Never watched by anyone', points: r.watch_points }
      : r.watch_points ? { code: 'stale-watch', label: 'Stale watch history', points: r.watch_points } : null,
    r.status_points ? { code: 'finished', label: 'Finished/released in Sonarr or Radarr', points: r.status_points } : null,
    r.mismatch_points ? { code: 'size-mismatch', label: 'Media server and *arr sizes differ', points: r.mismatch_points } : null,
  ].filter((x): x is { code: string; label: string; points: number } => !!x);
}

export function getCleanupCampaignDetail(
  id: number,
  plexUserId: string
): CleanupCampaignDetail | null {
  const campaign = getCleanupCampaign(id);
  if (!campaign) return null;
  const rows = getDb().prepare(
    `SELECT ci.*,
            EXISTS (SELECT 1 FROM keeps k WHERE k.rating_key = ci.rating_key) AS protected,
            EXISTS (SELECT 1 FROM keeps k WHERE k.rating_key = ci.rating_key
                    AND k.plex_user_id = @uid) AS kept_by_me,
            EXISTS (SELECT 1 FROM cleanup_campaign_reviews cr
                    WHERE cr.campaign_id = ci.campaign_id AND cr.rating_key = ci.rating_key
                      AND cr.plex_user_id = @uid) AS reviewed_by_me,
            (SELECT COUNT(*) FROM cleanup_campaign_reviews cr
             WHERE cr.campaign_id = ci.campaign_id AND cr.rating_key = ci.rating_key) AS review_count
     FROM cleanup_campaign_items ci
     WHERE ci.campaign_id = @id
     ORDER BY ci.rank ASC`
  ).all({ id, uid: plexUserId }) as Array<{
    rating_key: string; section_id: string; library_kind: LibraryKind; title: string;
    year: number | null; thumb: string | null; size_bytes: number; score: number;
    reasons_json: string; rank: number; protected: number; kept_by_me: number;
    reviewed_by_me: number; review_count: number;
  }>;
  const items: CleanupCampaignItem[] = rows.map((r) => ({
    ratingKey: r.rating_key,
    sectionId: r.section_id,
    libraryKind: r.library_kind,
    title: r.title,
    year: r.year,
    thumbUrl: r.thumb ? `/api/image?path=${encodeURIComponent(r.thumb)}&w=300&h=450` : null,
    sizeBytes: r.size_bytes,
    kept: !!r.protected,
    keptByMe: !!r.kept_by_me,
    rank: r.rank,
    score: r.score,
    reasons: JSON.parse(r.reasons_json) as CleanupCampaignItem['reasons'],
    reviewedByMe: !!r.reviewed_by_me,
    reviewCount: r.review_count,
    protectedByAnyone: !!r.protected,
    outcome: r.protected ? 'protected' : r.review_count > 0 ? 'released' : 'pending',
  }));
  return { ...campaign, items };
}

export function reviewCleanupCampaignItem(
  campaignId: number,
  ratingKey: string,
  plexUserId: string
): boolean {
  const campaign = getCleanupCampaign(campaignId);
  if (!campaign || campaign.status !== 'active' || now() > campaign.deadlineAt) return false;
  const info = getDb().prepare(
    `INSERT INTO cleanup_campaign_reviews
     (campaign_id, rating_key, plex_user_id, decision, reviewed_at)
     SELECT @campaignId, @ratingKey, @uid, 'release', @ts
     WHERE EXISTS (SELECT 1 FROM cleanup_campaign_items
                   WHERE campaign_id = @campaignId AND rating_key = @ratingKey)
     ON CONFLICT(campaign_id, rating_key, plex_user_id)
     DO UPDATE SET reviewed_at = excluded.reviewed_at`
  ).run({ campaignId, ratingKey, uid: plexUserId, ts: now() });
  return info.changes > 0;
}

export function removeCleanupCampaignReview(
  campaignId: number,
  ratingKey: string,
  plexUserId: string
): boolean {
  const campaign = getCleanupCampaign(campaignId);
  if (!campaign || campaign.status !== 'active' || now() > campaign.deadlineAt) return false;
  return getDb().prepare(
    `DELETE FROM cleanup_campaign_reviews
     WHERE campaign_id = ? AND rating_key = ? AND plex_user_id = ?`
  ).run(campaignId, ratingKey, plexUserId).changes > 0;
}

export function closeCleanupCampaign(id: number): boolean {
  const campaign = getCleanupCampaign(id);
  if (!campaign || campaign.status !== 'active') return false;
  if (now() < campaign.graceEndsAt) return false;
  return getDb().prepare(
    `UPDATE cleanup_campaigns SET status = 'closed', closed_at = ?
     WHERE id = ? AND status = 'active'`
  ).run(now(), id).changes > 0;
}

/**
 * Current safe hand-off set for external automation. Only closed campaigns are
 * eligible. Reviews are campaign snapshots, while media existence and the global
 * keep veto are evaluated live so a later keep removes an item on the next read.
 */
export function listAutomationReleases(): AutomationReleaseItem[] {
  const rows = getDb().prepare(
    `WITH eligible AS (
       SELECT c.id AS campaign_id, c.name AS campaign_name, c.closed_at,
              ci.rating_key, ci.section_id, ci.library_kind, ci.title, ci.year,
              ci.size_bytes, ci.score, ci.rank, ci.reasons_json,
              (SELECT COUNT(*) FROM cleanup_campaign_reviews cr
               WHERE cr.campaign_id = ci.campaign_id
                 AND cr.rating_key = ci.rating_key) AS review_count,
              m.guid_tmdb, m.guid_tvdb, m.guid_imdb,
              ROW_NUMBER() OVER (
                PARTITION BY ci.rating_key
                ORDER BY c.closed_at DESC, c.id DESC
              ) AS release_version
       FROM cleanup_campaigns c
       JOIN cleanup_campaign_items ci ON ci.campaign_id = c.id
       JOIN media_items m ON m.rating_key = ci.rating_key AND m.removed = 0
       WHERE c.status = 'closed'
         AND EXISTS (SELECT 1 FROM cleanup_campaign_reviews cr
                     WHERE cr.campaign_id = ci.campaign_id
                       AND cr.rating_key = ci.rating_key)
         AND NOT EXISTS (SELECT 1 FROM keeps k WHERE k.rating_key = ci.rating_key)
     )
     SELECT * FROM eligible
     WHERE release_version = 1
     ORDER BY closed_at ASC, campaign_id ASC, rank ASC`
  ).all() as Array<{
    campaign_id: number; campaign_name: string; closed_at: number;
    rating_key: string; section_id: string; library_kind: LibraryKind;
    title: string; year: number | null; size_bytes: number; score: number;
    rank: number; reasons_json: string; review_count: number;
    guid_tmdb: string | null; guid_tvdb: string | null; guid_imdb: string | null;
    release_version: number;
  }>;
  return rows.map((r) => ({
    campaignId: r.campaign_id,
    campaignName: r.campaign_name,
    campaignClosedAt: r.closed_at,
    ratingKey: r.rating_key,
    sectionId: r.section_id,
    libraryKind: r.library_kind,
    title: r.title,
    year: r.year,
    sizeBytes: r.size_bytes,
    score: r.score,
    rank: r.rank,
    reasons: JSON.parse(r.reasons_json) as AutomationReleaseItem['reasons'],
    reviewCount: r.review_count,
    guidTmdb: r.guid_tmdb,
    guidTvdb: r.guid_tvdb,
    guidImdb: r.guid_imdb,
  }));
}

/**
 * Largest titles NOBODY on the server has ever watched, largest first. The
 * strongest reclaim signal (Big Picture "Never watched" drill-down). Carries
 * kept flags for this user so the table can show what's protected.
 */
export function neverWatchedItems(
  limit: number,
  offset: number,
  plexUserId: string
): MediaWithKeep[] {
  return getDb()
    .prepare(
      `SELECT m.*,
              EXISTS (SELECT 1 FROM keeps k WHERE k.rating_key = m.rating_key) AS kept,
              (km.rating_key IS NOT NULL) AS kept_by_me
       FROM media_items m
       LEFT JOIN keeps km
         ON km.rating_key = m.rating_key AND km.plex_user_id = @uid
       WHERE m.removed = 0
         AND NOT EXISTS (SELECT 1 FROM watch_history w WHERE w.rating_key = m.rating_key)
       ORDER BY m.size_bytes DESC
       LIMIT @limit OFFSET @offset`
    )
    .all({ uid: plexUserId, limit, offset }) as MediaWithKeep[];
}

/** One marked-for-delete title with who released it (Big Picture drill-down). */
export interface MarkedForDeleteItem {
  ratingKey: string;
  title: string;
  year: number | null;
  sectionId: string;
  libraryKind: LibraryKind;
  sizeBytes: number;
  thumb: string | null;
  /** Still protected because someone keeps it (released but not reclaimable). */
  keptByAnyone: boolean;
  /** Everyone who marked it "OK to delete" (the one place identity is shown). */
  markedBy: { plexUserId: string; username: string | null }[];
}

/**
 * Items anyone marked "OK to delete", largest first, with the markers' names
 * (Big Picture attribution). One title can be released by several requesters,
 * so markers is an array; `keptByAnyone` flags titles still protected by a keep.
 */
export function markedForDeleteItems(): MarkedForDeleteItem[] {
  const rows = getDb()
    .prepare(
      `SELECT m.rating_key, m.title, m.year, m.section_id, m.library_kind,
              m.size_bytes, m.thumb,
              EXISTS (SELECT 1 FROM keeps k WHERE k.rating_key = m.rating_key) AS kept,
              ud.plex_user_id AS marker_id, u.username AS marker_name
       FROM user_deletes ud
       JOIN media_items m ON m.rating_key = ud.rating_key AND m.removed = 0
       LEFT JOIN users u ON u.plex_user_id = ud.plex_user_id
       ORDER BY m.size_bytes DESC, m.title COLLATE NOCASE ASC, ud.marked_at ASC`
    )
    .all() as {
    rating_key: string;
    title: string;
    year: number | null;
    section_id: string;
    library_kind: LibraryKind;
    size_bytes: number;
    thumb: string | null;
    kept: number;
    marker_id: string;
    marker_name: string | null;
  }[];
  // Group markers per item; Map preserves the size-DESC insertion order.
  const byItem = new Map<string, MarkedForDeleteItem>();
  for (const r of rows) {
    let item = byItem.get(r.rating_key);
    if (!item) {
      item = {
        ratingKey: r.rating_key,
        title: r.title,
        year: r.year,
        sectionId: r.section_id,
        libraryKind: r.library_kind,
        sizeBytes: r.size_bytes,
        thumb: r.thumb,
        keptByAnyone: !!r.kept,
        markedBy: [],
      };
      byItem.set(r.rating_key, item);
    }
    item.markedBy.push({ plexUserId: r.marker_id, username: r.marker_name });
  }
  return [...byItem.values()];
}

/**
 * Titles whose current household decision is Sonarr archiving rather than full
 * title removal, plus running series regardless of individual release modes.
 * For other titles a single remove_title decision wins, matching getArchiveTarget.
 * Maintainerr must never receive these titles because its collection action can
 * remove the complete series instead of only the archived episode files.
 */
export function maintainerrArchiveExclusions(): Set<string> {
  const rows = getDb().prepare(
    `SELECT rating_key
       FROM user_deletes
      GROUP BY rating_key
     HAVING SUM(CASE WHEN release_mode = 'remove_title' THEN 1 ELSE 0 END) = 0
        AND SUM(CASE WHEN release_mode IN ('archive_existing', 'archive_completed')
                     THEN 1 ELSE 0 END) > 0`
  ).all() as { rating_key: string }[];
  return new Set([...rows.map((row) => row.rating_key), ...returningSeriesIds()]);
}

/** Running series must never enter a full-title removal collection. */
export function returningSeriesIds(): Set<string> {
  const rows = getDb().prepare(
    `SELECT m.rating_key FROM media_items m
       JOIN arr_items a ON a.rating_key = m.rating_key AND a.source = 'sonarr'
      WHERE m.removed = 0 AND m.library_kind = 'show'
        AND LOWER(TRIM(a.status)) IN ('returning', 'returning series', 'continuing')`
  ).all() as { rating_key: string }[];
  return new Set(rows.map((row) => row.rating_key));
}

/** Distinct titles + summed bytes that anyone marked "OK to delete" (the KPI). */
export function markedForDeleteSummary(): { titles: number; bytes: number } {
  const row = getDb()
    .prepare(
      `SELECT COUNT(*) AS titles, COALESCE(SUM(m.size_bytes), 0) AS bytes
       FROM media_items m
       WHERE m.removed = 0
         AND EXISTS (SELECT 1 FROM user_deletes d WHERE d.rating_key = m.rating_key)`
    )
    .get() as { titles: number; bytes: number };
  return { titles: row.titles, bytes: row.bytes };
}

/** Total bytes that could be freed (everything not kept). */
export function reclaimableTotalBytes(): number {
  const row = getDb()
    .prepare(
      `SELECT COALESCE(SUM(size_bytes), 0) AS total FROM media_items
       WHERE removed = 0 AND rating_key NOT IN (SELECT rating_key FROM keeps)`
    )
    .get() as { total: number };
  return row.total;
}

export interface LibraryStats {
  totalItems: number;
  totalBytes: number;
  keptItems: number;
  keptBytes: number;
  reclaimableBytes: number;
}

export function libraryStats(): LibraryStats {
  const db = getDb();
  const totals = db
    .prepare(
      `SELECT COUNT(*) AS items, COALESCE(SUM(size_bytes), 0) AS bytes
       FROM media_items WHERE removed = 0`
    )
    .get() as { items: number; bytes: number };
  const kept = db
    .prepare(
      `SELECT COUNT(*) AS items, COALESCE(SUM(m.size_bytes), 0) AS bytes
       FROM media_items m
       WHERE m.removed = 0
         AND EXISTS (SELECT 1 FROM keeps k WHERE k.rating_key = m.rating_key)`
    )
    .get() as { items: number; bytes: number };
  return {
    totalItems: totals.items,
    totalBytes: totals.bytes,
    keptItems: kept.items,
    keptBytes: kept.bytes,
    reclaimableBytes: totals.bytes - kept.bytes,
  };
}

/** Distinct sections present in the synced data, with counts. */
export function sectionsWithCounts(): {
  section_id: string;
  library_kind: LibraryKind;
  n: number;
}[] {
  return getDb()
    .prepare(
      `SELECT section_id, library_kind, COUNT(*) AS n
       FROM media_items WHERE removed = 0
       GROUP BY section_id, library_kind`
    )
    .all() as { section_id: string; library_kind: LibraryKind; n: number }[];
}

/** Per-section item count + total bytes (for the library sidebar + storage). */
export function sectionSizeSummary(): {
  section_id: string;
  library_kind: LibraryKind;
  n: number;
  bytes: number;
}[] {
  return getDb()
    .prepare(
      `SELECT section_id, library_kind, COUNT(*) AS n,
              COALESCE(SUM(size_bytes), 0) AS bytes
       FROM media_items WHERE removed = 0
       GROUP BY section_id, library_kind`
    )
    .all() as {
    section_id: string;
    library_kind: LibraryKind;
    n: number;
    bytes: number;
  }[];
}

/**
 * Per-library breakdown for a given user. Every non-removed title falls into
 * exactly one of three buckets so the byte/item counts partition the total:
 *   - kept     = protected (ANYONE keeps it; safe from reclaim)
 *   - dontcare = not protected AND this user marked "don't care"
 *   - undecided= not protected AND this user hasn't decided (their triage queue)
 * `kept_by_me_*` is a sub-count of `kept_*` (how much of the protected set is
 * the caller's own keep). Reclaimable = dontcare + undecided = bytes - kept.
 * `unwatched_*` is independent: items NOBODY on the server has ever watched.
 */
export interface LibrarySummaryRow {
  section_id: string;
  items: number;
  bytes: number;
  kept_items: number;
  kept_bytes: number;
  kept_by_me_items: number;
  kept_by_me_bytes: number;
  dontcare_items: number;
  dontcare_bytes: number;
  undecided_items: number;
  undecided_bytes: number;
  unwatched_items: number;
  unwatched_bytes: number;
  // Never-watched-by-anyone bytes, split by THIS user's keep bucket (so the
  // never-watched total can be drawn with the same kept/dontcare/undecided
  // breakdown as the composition bar). These four sum to `unwatched_bytes`.
  unwatched_kept_bytes: number; // protected (anyone keeps it) + never watched
  unwatched_kept_by_me_bytes: number; // this user keeps it + never watched
  unwatched_dontcare_bytes: number;
  unwatched_undecided_bytes: number;
}

export function librarySummary(plexUserId: string): LibrarySummaryRow[] {
  const protectedExpr =
    'EXISTS (SELECT 1 FROM keeps k WHERE k.rating_key = m.rating_key)';
  // "Never watched by anyone" — no watch_history row for this item, any user.
  const notWatchedExpr =
    'NOT EXISTS (SELECT 1 FROM watch_history w WHERE w.rating_key = m.rating_key)';
  return getDb()
    .prepare(
      `SELECT m.section_id,
              COUNT(*) AS items,
              COALESCE(SUM(m.size_bytes), 0) AS bytes,
              COALESCE(SUM(CASE WHEN ${protectedExpr} THEN 1 ELSE 0 END), 0) AS kept_items,
              COALESCE(SUM(CASE WHEN ${protectedExpr} THEN m.size_bytes ELSE 0 END), 0) AS kept_bytes,
              COALESCE(SUM(CASE WHEN km.rating_key IS NOT NULL THEN 1 ELSE 0 END), 0) AS kept_by_me_items,
              COALESCE(SUM(CASE WHEN km.rating_key IS NOT NULL THEN m.size_bytes ELSE 0 END), 0) AS kept_by_me_bytes,
              COALESCE(SUM(CASE WHEN NOT ${protectedExpr} AND s.rating_key IS NOT NULL THEN 1 ELSE 0 END), 0) AS dontcare_items,
              COALESCE(SUM(CASE WHEN NOT ${protectedExpr} AND s.rating_key IS NOT NULL THEN m.size_bytes ELSE 0 END), 0) AS dontcare_bytes,
              COALESCE(SUM(CASE WHEN NOT ${protectedExpr} AND s.rating_key IS NULL THEN 1 ELSE 0 END), 0) AS undecided_items,
              COALESCE(SUM(CASE WHEN NOT ${protectedExpr} AND s.rating_key IS NULL THEN m.size_bytes ELSE 0 END), 0) AS undecided_bytes,
              COALESCE(SUM(CASE WHEN ${notWatchedExpr} THEN 1 ELSE 0 END), 0) AS unwatched_items,
              COALESCE(SUM(CASE WHEN ${notWatchedExpr} THEN m.size_bytes ELSE 0 END), 0) AS unwatched_bytes,
              COALESCE(SUM(CASE WHEN ${notWatchedExpr} AND ${protectedExpr} THEN m.size_bytes ELSE 0 END), 0) AS unwatched_kept_bytes,
              COALESCE(SUM(CASE WHEN ${notWatchedExpr} AND km.rating_key IS NOT NULL THEN m.size_bytes ELSE 0 END), 0) AS unwatched_kept_by_me_bytes,
              COALESCE(SUM(CASE WHEN ${notWatchedExpr} AND NOT ${protectedExpr} AND s.rating_key IS NOT NULL THEN m.size_bytes ELSE 0 END), 0) AS unwatched_dontcare_bytes,
              COALESCE(SUM(CASE WHEN ${notWatchedExpr} AND NOT ${protectedExpr} AND s.rating_key IS NULL THEN m.size_bytes ELSE 0 END), 0) AS unwatched_undecided_bytes
       FROM media_items m
       LEFT JOIN keeps km ON km.rating_key = m.rating_key AND km.plex_user_id = @uid
       LEFT JOIN user_skips s ON s.rating_key = m.rating_key AND s.plex_user_id = @uid
       WHERE m.removed = 0
       GROUP BY m.section_id`
    )
    .all({ uid: plexUserId }) as LibrarySummaryRow[];
}

/** Total used bytes per section id (used by the storage report). */
export function usedBytesBySection(): Map<string, number> {
  const rows = getDb()
    .prepare(
      `SELECT section_id, COALESCE(SUM(size_bytes), 0) AS bytes
       FROM media_items WHERE removed = 0
       GROUP BY section_id`
    )
    .all() as { section_id: string; bytes: number }[];
  return new Map(rows.map((r) => [r.section_id, r.bytes]));
}

// ---------------------------------------------------------------------------
// Watch history (Tautulli sync writes these)
// ---------------------------------------------------------------------------

export function upsertWatchBatch(
  rows: {
    plexUserId: string;
    ratingKey: string;
    plays: number;
    lastWatched: number | null;
  }[]
): number {
  const db = getDb();
  const stmt = db.prepare(
    `INSERT INTO watch_history (plex_user_id, rating_key, plays, last_watched)
     VALUES (@plexUserId, @ratingKey, @plays, @lastWatched)
     ON CONFLICT(plex_user_id, rating_key) DO UPDATE SET
       plays = excluded.plays,
       last_watched = excluded.last_watched`
  );
  const run = db.transaction((rs: typeof rows) => {
    for (const r of rs) stmt.run(r);
  });
  run(rows);
  return rows.length;
}

/** Replace the complete watch cache after a successful full-source refresh. */
export function replaceWatchBatch(
  rows: {
    plexUserId: string;
    ratingKey: string;
    plays: number;
    lastWatched: number | null;
  }[]
): number {
  const db = getDb();
  const replace = db.transaction((rs: typeof rows) => {
    db.prepare('DELETE FROM watch_history').run();
    upsertWatchBatch(rs);
  });
  replace(rows);
  return rows.length;
}

/** Rating keys the given user has watched (for the "you watched" badge). */
export function watchedRatingKeys(plexUserId: string): Set<string> {
  const rows = getDb()
    .prepare('SELECT rating_key FROM watch_history WHERE plex_user_id = ?')
    .all(plexUserId) as { rating_key: string }[];
  return new Set(rows.map((r) => r.rating_key));
}

/** Latest known watch timestamp across every media-server user, keyed by item.
 * A missing key means nobody has ever watched the item in the trusted cache. */
export function latestWatchedAtByItem(): Map<string, number | null> {
  const rows = getDb()
    .prepare(
      `SELECT rating_key, MAX(last_watched) AS last_watched
       FROM watch_history
       GROUP BY rating_key`
    )
    .all() as { rating_key: string; last_watched: number | null }[];
  return new Map(rows.map((row) => [row.rating_key, row.last_watched]));
}

// ---------------------------------------------------------------------------
// Sync state
// ---------------------------------------------------------------------------

export function getSyncStatus(): SyncStatus {
  const row = getDb()
    .prepare('SELECT * FROM sync_state WHERE id = 1')
    .get() as {
    last_run: number | null;
    last_status: string | null;
    last_message: string | null;
    items_synced: number | null;
  };
  return {
    lastRun: row.last_run,
    lastStatus: row.last_status,
    lastMessage: row.last_message,
    itemsSynced: row.items_synced,
  };
}

export function setSyncStatus(s: Partial<SyncStatus>): void {
  const cur = getSyncStatus();
  const next = { ...cur, ...s };
  getDb()
    .prepare(
      `UPDATE sync_state SET
         last_run = @lastRun,
         last_status = @lastStatus,
         last_message = @lastMessage,
         items_synced = @itemsSynced
       WHERE id = 1`
    )
    .run(next);
}

// ---------------------------------------------------------------------------
// Per-job state (scheduled refresh jobs)
// ---------------------------------------------------------------------------

const DEFAULT_JOB_STATE: Omit<JobState, 'jobId'> = {
  lastRun: null,
  lastStatus: 'never',
  lastMessage: null,
  lastDurationMs: null,
  lastResult: null,
};

function rowToJobState(jobId: string, row: {
  last_run: number | null;
  last_status: string | null;
  last_message: string | null;
  last_duration_ms: number | null;
  last_result: number | null;
} | undefined): JobState {
  if (!row) return { jobId, ...DEFAULT_JOB_STATE };
  return {
    jobId,
    lastRun: row.last_run,
    lastStatus: (row.last_status as JobState['lastStatus']) ?? 'never',
    lastMessage: row.last_message,
    lastDurationMs: row.last_duration_ms,
    lastResult: row.last_result,
  };
}

export function getJobState(jobId: string): JobState {
  const row = getDb()
    .prepare('SELECT * FROM job_state WHERE job_id = ?')
    .get(jobId) as Parameters<typeof rowToJobState>[1];
  return rowToJobState(jobId, row);
}

export function getAllJobState(): JobState[] {
  const rows = getDb().prepare('SELECT * FROM job_state').all() as {
    job_id: string;
    last_run: number | null;
    last_status: string | null;
    last_message: string | null;
    last_duration_ms: number | null;
    last_result: number | null;
  }[];
  return rows.map((r) => rowToJobState(r.job_id, r));
}

export function setJobState(jobId: string, s: Partial<Omit<JobState, 'jobId'>>): void {
  const cur = getJobState(jobId);
  const next = { ...cur, ...s, jobId };
  getDb()
    .prepare(
      `INSERT INTO job_state
         (job_id, last_run, last_status, last_message, last_duration_ms, last_result)
       VALUES (@jobId, @lastRun, @lastStatus, @lastMessage, @lastDurationMs, @lastResult)
       ON CONFLICT(job_id) DO UPDATE SET
         last_run = excluded.last_run,
         last_status = excluded.last_status,
         last_message = excluded.last_message,
         last_duration_ms = excluded.last_duration_ms,
         last_result = excluded.last_result`
    )
    .run(next);
}

export function isJobRunning(jobId: string): boolean {
  return getJobState(jobId).lastStatus === 'running';
}

/**
 * Flip any job still marked 'running' to 'error' — called once at boot. A
 * process killed mid-job leaves its persisted 'running' row behind, which
 * would otherwise gate that job out of the scheduler AND manual runs forever.
 * last_run is untouched so the schedule re-fires the job normally.
 */
export function resetInterruptedJobs(): number {
  const progressRows = getDb().prepare("SELECT key, value FROM settings WHERE key LIKE 'job_progress:%'")
    .all() as { key: string; value: string }[];
  for (const row of progressRows) {
    try {
      const progress = JSON.parse(row.value);
      if (progress.status === 'running') setSetting(row.key, JSON.stringify({ ...progress, status: 'error' }));
    } catch { /* Ignore invalid legacy progress, not job state. */ }
  }
  getDb().prepare("UPDATE source_freshness SET outcome = 'error' WHERE outcome = 'running'").run();
  return getDb()
    .prepare(
      `UPDATE job_state SET last_status = 'error',
         last_message = 'Interrupted by server restart'
       WHERE last_status IN ('running', 'queued')`
    )
    .run().changes;
}

/** Append a finished run to the activity log, pruning to the most recent 100. */
export function recordJobRun(run: {
  jobId: string;
  startedAt: number;
  endedAt: number;
  status: string;
  message: string | null;
  durationMs: number;
  result: number | null;
}): void {
  const db = getDb();
  db.prepare(
    `INSERT INTO job_runs (job_id, started_at, ended_at, status, message, duration_ms, result)
     VALUES (@jobId, @startedAt, @endedAt, @status, @message, @durationMs, @result)`
  ).run(run);
  db.prepare(
    `DELETE FROM job_runs WHERE id NOT IN (
       SELECT id FROM job_runs ORDER BY started_at DESC LIMIT 100
     )`
  ).run();
}

// ---------------------------------------------------------------------------
// App event log
// ---------------------------------------------------------------------------

/** Append a log line, pruning to the most recent 1000. */
export function logEvent(
  level: 'info' | 'warn' | 'error',
  source: string,
  message: string
): void {
  const db = getDb();
  db.prepare(
    'INSERT INTO logs (ts, level, source, message) VALUES (?, ?, ?, ?)'
  ).run(now(), level, source, message);
  db.prepare(
    `DELETE FROM logs WHERE id NOT IN (SELECT id FROM logs ORDER BY ts DESC LIMIT 1000)`
  ).run();
}

/** Recent log lines, newest first; optional level + keyword filters. */
export function recentLogs(
  opts: { level?: string; limit?: number; q?: string } = {}
): LogRow[] {
  const where: string[] = [];
  const params: Record<string, unknown> = { limit: opts.limit ?? 200 };
  if (opts.level && opts.level !== 'all') {
    where.push('level = @level');
    params.level = opts.level;
  }
  // Keyword search across message + source (SQLite LIKE is already
  // case-insensitive for ASCII).
  if (opts.q && opts.q.trim()) {
    where.push('(message LIKE @q OR source LIKE @q)');
    params.q = `%${opts.q.trim()}%`;
  }
  // id DESC tiebreaks same-second entries (ts has second resolution).
  const sql = `SELECT * FROM logs${
    where.length ? ` WHERE ${where.join(' AND ')}` : ''
  } ORDER BY ts DESC, id DESC LIMIT @limit`;
  return getDb().prepare(sql).all(params) as LogRow[];
}

export function clearLogs(): void {
  getDb().prepare('DELETE FROM logs').run();
}

export interface MaintainerrHistoryInput {
  eventType: string;
  ratingKey?: string | null;
  title?: string | null;
  year?: number | null;
  libraryKind?: LibraryKind | null;
  collectionId?: number | null;
  collectionTitle?: string | null;
  action: string;
  reason: string;
  planHash?: string | null;
}

/** Store one Maintainerr audit snapshot. When dedupeSeconds is set, an identical
 * event (type/item/collection/reason/hash) is recorded at most once per window. */
export function recordMaintainerrHistory(
  event: MaintainerrHistoryInput,
  dedupeSeconds = 0
): boolean {
  const db = getDb();
  const row = {
    ts: now(),
    eventType: event.eventType,
    ratingKey: event.ratingKey ?? null,
    title: event.title ?? null,
    year: event.year ?? null,
    libraryKind: event.libraryKind ?? null,
    collectionId: event.collectionId ?? null,
    collectionTitle: event.collectionTitle ?? null,
    action: event.action,
    reason: event.reason,
    planHash: event.planHash ?? null,
  };
  if (dedupeSeconds > 0) {
    const duplicate = db.prepare(
      `SELECT 1 FROM maintainerr_history
       WHERE event_type = @eventType
         AND rating_key IS @ratingKey
         AND collection_id IS @collectionId
         AND reason = @reason
         AND plan_hash IS @planHash
         AND ts >= @cutoff
       LIMIT 1`
    ).get({ ...row, cutoff: row.ts - dedupeSeconds });
    if (duplicate) return false;
  }
  db.prepare(
    `INSERT INTO maintainerr_history
       (ts, event_type, rating_key, title, year, library_kind, collection_id,
        collection_title, action, reason, plan_hash)
     VALUES
       (@ts, @eventType, @ratingKey, @title, @year, @libraryKind, @collectionId,
        @collectionTitle, @action, @reason, @planHash)`
  ).run(row);
  db.prepare(
    `DELETE FROM maintainerr_history WHERE id NOT IN (
       SELECT id FROM maintainerr_history ORDER BY ts DESC, id DESC LIMIT 1000
     )`
  ).run();
  return true;
}

export function recentMaintainerrHistory(
  limit = 100,
  ratingKey?: string
): MaintainerrHistoryEvent[] {
  const rows = getDb().prepare(
    `SELECT * FROM maintainerr_history
     ${ratingKey ? 'WHERE rating_key = @ratingKey' : ''}
     ORDER BY ts DESC, id DESC LIMIT @limit`
  ).all({ ratingKey, limit: Math.max(1, Math.min(500, Math.floor(limit))) }) as Array<{
    id: number; ts: number; event_type: string; rating_key: string | null;
    title: string | null; year: number | null; library_kind: LibraryKind | null;
    collection_id: number | null; collection_title: string | null;
    action: string; reason: string; plan_hash: string | null;
  }>;
  return rows.map((row) => ({
    id: row.id,
    ts: row.ts,
    eventType: row.event_type,
    ratingKey: row.rating_key,
    title: row.title,
    year: row.year,
    libraryKind: row.library_kind,
    collectionId: row.collection_id,
    collectionTitle: row.collection_title,
    action: row.action,
    reason: row.reason,
    planHash: row.plan_hash,
  }));
}

export type MaintainerrAutomaticRule =
  | 'requester_unwatched_180d'
  | 'global_unwatched_540d';

export interface MaintainerrRuleMatch extends MediaItem {
  rule: MaintainerrAutomaticRule;
}

export interface MaintainerrRuleTracking {
  ratingKey: string;
  rule: MaintainerrAutomaticRule;
  firstEligibleAt: number;
  lastConfirmedAt: number;
}

/**
 * Current automatic Maintainerr rule matches. The global Keep veto is part of
 * the query, not a caller convention. Call only while the watch cache is trusted:
 * an empty trusted cache means never watched, while an untrusted cache is unknown.
 * ANY user's recent watch vetoes both rules, independently of requester identity
 * and of the household-rule enable switch. Live sessions are checked by callers.
 */
export function maintainerrAutomaticRuleMatches(
  at = now(), rules: MaintainerrAutomaticRules = defaultMaintainerrRules(), watchAgeDays = 180
): MaintainerrRuleMatch[] {
  return getDb().prepare(
    `WITH protected AS (
       SELECT DISTINCT rating_key FROM watch_history WHERE last_watched > @watchCutoff
     )
     SELECT m.*, 'requester_unwatched_180d' AS rule
       FROM media_items m
      WHERE m.removed = 0
        AND ((m.library_kind = 'movie' AND @movieRequesterEnabled = 1)
          OR (m.library_kind = 'show' AND @showRequesterEnabled = 1))
        AND NOT EXISTS (SELECT 1 FROM keeps k WHERE k.rating_key = m.rating_key)
        AND NOT EXISTS (SELECT 1 FROM protected p WHERE p.rating_key = m.rating_key)
        AND EXISTS (
          SELECT 1 FROM seerr_requests sr
           WHERE sr.rating_key = m.rating_key
             AND NOT EXISTS (
               SELECT 1 FROM watch_history w
                WHERE w.rating_key = sr.rating_key
                  AND w.plex_user_id = sr.plex_user_id
                  AND w.last_watched > CASE m.library_kind
                    WHEN 'movie' THEN @movieRequesterCutoff ELSE @showRequesterCutoff END
             )
        )
      UNION ALL
     SELECT m.*, 'global_unwatched_540d' AS rule
       FROM media_items m
      WHERE m.removed = 0
        AND ((m.library_kind = 'movie' AND @movieGlobalEnabled = 1)
          OR (m.library_kind = 'show' AND @showGlobalEnabled = 1))
        AND NOT EXISTS (SELECT 1 FROM keeps k WHERE k.rating_key = m.rating_key)
        AND NOT EXISTS (SELECT 1 FROM protected p WHERE p.rating_key = m.rating_key)
        AND NOT EXISTS (
          SELECT 1 FROM watch_history w
           WHERE w.rating_key = m.rating_key
             AND w.last_watched > CASE m.library_kind
               WHEN 'movie' THEN @movieGlobalCutoff ELSE @showGlobalCutoff END
        )`
  ).all({
    watchCutoff: at - watchAgeDays * 86400,
    movieRequesterEnabled: Number(rules.movie.requesterEnabled),
    showRequesterEnabled: Number(rules.show.requesterEnabled),
    movieGlobalEnabled: Number(rules.movie.globalEnabled),
    showGlobalEnabled: Number(rules.show.globalEnabled),
    movieRequesterCutoff: at - rules.movie.requesterDays * 86400,
    showRequesterCutoff: at - rules.show.requesterDays * 86400,
    movieGlobalCutoff: at - rules.movie.globalDays * 86400,
    showGlobalCutoff: at - rules.show.globalDays * 86400,
  }) as MaintainerrRuleMatch[];
}

/** Changed rule settings require a new uninterrupted observation period. */
export function resetMaintainerrRuleTracking(kinds: readonly ('movie' | 'show')[]): void {
  const remove = getDb().prepare(`DELETE FROM maintainerr_rule_tracking WHERE rating_key IN (
    SELECT rating_key FROM media_items WHERE library_kind = ?
  )`);
  for (const kind of kinds) remove.run(kind);
}

/** Read the persisted observation clocks without changing them (preview-safe). */
export function maintainerrRuleTracking(): MaintainerrRuleTracking[] {
  const rows = getDb().prepare(
    `SELECT rating_key, rule, first_eligible_at, last_confirmed_at
       FROM maintainerr_rule_tracking
      ORDER BY rating_key, rule`
  ).all() as Array<{
    rating_key: string;
    rule: MaintainerrAutomaticRule;
    first_eligible_at: number;
    last_confirmed_at: number;
  }>;
  return rows.map((row) => ({
    ratingKey: row.rating_key,
    rule: row.rule,
    firstEligibleAt: row.first_eligible_at,
    lastConfirmedAt: row.last_confirmed_at,
  }));
}

/**
 * Reconcile trusted, live rule matches atomically. Existing first-seen times are
 * preserved; conditions no longer true are removed so a later match starts over.
 */
export function reconcileMaintainerrRuleTracking(
  matches: Array<{ ratingKey: string; rule: MaintainerrAutomaticRule }>,
  at = now()
): MaintainerrRuleTracking[] {
  const db = getDb();
  const unique = new Map(matches.map((match) => [`${match.ratingKey}\0${match.rule}`, match]));
  const previous = new Map(
    maintainerrRuleTracking().map((row) => [`${row.ratingKey}\0${row.rule}`, row])
  );
  db.transaction(() => {
    db.prepare('DELETE FROM maintainerr_rule_tracking').run();
    const insert = db.prepare(
      `INSERT INTO maintainerr_rule_tracking
       (rating_key, rule, first_eligible_at, last_confirmed_at)
       VALUES (@ratingKey, @rule, @firstEligibleAt, @at)`
    );
    for (const [key, match] of unique) {
      insert.run({
        ...match,
        firstEligibleAt: previous.get(key)?.firstEligibleAt ?? at,
        at,
      });
    }
  })();
  return maintainerrRuleTracking();
}

/** Clear cached Seerr requests for everyone (rebuilt by the requests job). */
export function clearSeerrRequests(): number {
  return getDb().prepare('DELETE FROM seerr_requests').run().changes;
}

/** Clear cached watch history (rebuilt by the Tautulli job). */
export function clearWatchHistory(): number {
  const db = getDb();
  return db.transaction(() => {
    const changes = db.prepare('DELETE FROM watch_history').run().changes;
    // A cleared cache must not be interpreted as a successful empty refresh.
    db.prepare("DELETE FROM settings WHERE key = 'watch_source_fingerprint'").run();
    db.prepare("DELETE FROM source_freshness WHERE source = 'watch'").run();
    return changes;
  })();
}

/**
 * Wipe all media + user-decision + cache data for a fresh reseed (dev seed's
 * `--reset`; children before media_items for FK order). Settings, users, logs,
 * and job_state survive. One transaction — a partial wipe would be worse than
 * none.
 */
export function resetAllData(): void {
  const db = getDb();
  db.transaction(() => {
    for (const t of [
      'maintainerr_rule_tracking',
      'cleanup_campaign_reviews',
      'cleanup_campaign_items',
      'cleanup_campaigns',
      'seerr_requests',
      'watch_history',
      'user_skips',
      'user_deletes',
      'keeps',
      'arr_items',
      'arr_unmatched',
      'job_runs',
      'source_freshness',
      'maintainerr_history',
      'maintainerr_pending_writes',
      'media_items',
    ]) {
      db.prepare(`DELETE FROM ${t}`).run();
    }
    db.prepare("DELETE FROM settings WHERE key = 'maintainerr_safety_state'").run();
  })();
}

/** Most recent job runs across all jobs (for the admin activity log). */
export function recentJobRuns(limit: number): JobRun[] {
  const rows = getDb()
    .prepare(
      `SELECT id, job_id, started_at, ended_at, status, message, duration_ms, result
       FROM job_runs ORDER BY started_at DESC LIMIT ?`
    )
    .all(limit) as {
    id: number;
    job_id: string;
    started_at: number;
    ended_at: number | null;
    status: string | null;
    message: string | null;
    duration_ms: number | null;
    result: number | null;
  }[];
  return rows.map((r) => ({
    id: r.id,
    jobId: r.job_id,
    startedAt: r.started_at,
    endedAt: r.ended_at,
    status: r.status,
    message: r.message,
    durationMs: r.duration_ms,
    result: r.result,
  }));
}

// ---------------------------------------------------------------------------
// Seerr request cache (refreshed by the 'requests' job)
// ---------------------------------------------------------------------------

/** Replace this user's cached Seerr request keys atomically. */
export function replaceSeerrRequests(
  plexUserId: string,
  ratingKeys: string[]
): void {
  const db = getDb();
  const del = db.prepare(
    `DELETE FROM seerr_requests WHERE plex_user_id = ? AND source = 'seerr'`
  );
  const removeFallback = db.prepare(
    `DELETE FROM seerr_requests WHERE rating_key = ? AND source = 'admin_fallback'`
  );
  const ins = db.prepare(
    `INSERT INTO seerr_requests (plex_user_id, rating_key, source) VALUES (?, ?, 'seerr')
     ON CONFLICT(plex_user_id, rating_key) DO UPDATE SET source = 'seerr'`
  );
  db.transaction(() => {
    del.run(plexUserId);
    for (const rk of new Set(ratingKeys)) {
      // A real Seerr match always wins, including when it belongs to another
      // user than the owner who temporarily held the fallback assignment.
      removeFallback.run(rk);
      ins.run(plexUserId, rk);
    }
  })();
}

/**
 * Assign every active title without any real Seerr requester to the server
 * Owner/Admin. Existing synthetic rows are rebuilt atomically, so removed media
 * and titles that gained a real requester disappear from the fallback set.
 */
export function reconcileUnrequestedMediaOwner(
  ownerId: string,
  reopenAll = false
): number {
  const db = getDb();
  return db.transaction(() => {
    const previous = new Set(
      (db.prepare(
        `SELECT rating_key FROM seerr_requests WHERE source = 'admin_fallback'`
      ).all() as { rating_key: string }[]).map((row) => row.rating_key)
    );
    db.prepare(`DELETE FROM seerr_requests WHERE source = 'admin_fallback'`).run();
    const inserted = db.prepare(
      `INSERT INTO seerr_requests (plex_user_id, rating_key, source)
       SELECT @ownerId, m.rating_key, 'admin_fallback'
         FROM media_items m
        WHERE m.removed = 0
          AND NOT EXISTS (
            SELECT 1 FROM seerr_requests sr
             WHERE sr.rating_key = m.rating_key AND sr.source = 'seerr'
          )`
    ).run({ ownerId }).changes;

    // These titles were skipped before they became the Owner's responsibility.
    // Re-open every existing fallback once on feature migration/owner change and
    // thereafter only newly assigned titles. A skip made after assignment remains
    // a deliberate decision and survives ordinary daily request refreshes.
    const fallbackRows = db.prepare(
      `SELECT rating_key FROM seerr_requests
        WHERE plex_user_id = ? AND source = 'admin_fallback'`
    ).all(ownerId) as { rating_key: string }[];
    const clearSkip = db.prepare(
      `DELETE FROM user_skips WHERE plex_user_id = ? AND rating_key = ?`
    );
    for (const row of fallbackRows) {
      if (reopenAll || !previous.has(row.rating_key)) {
        clearSkip.run(ownerId, row.rating_key);
      }
    }
    return inserted;
  })();
}

/** Cached Seerr request rating keys for a user. */
export function seerrRequestKeys(plexUserId: string): string[] {
  const rows = getDb()
    .prepare('SELECT rating_key FROM seerr_requests WHERE plex_user_id = ?')
    .all(plexUserId) as { rating_key: string }[];
  return rows.map((r) => r.rating_key);
}

// ---------------------------------------------------------------------------
// Sonarr / Radarr cache (refreshed by the 'arr' job) — backs the Quality view
// ---------------------------------------------------------------------------

export interface ArrItemInput {
  ratingKey: string;
  source: 'sonarr' | 'radarr';
  instanceId: string;
  instanceName: string;
  arrId: number | null;
  monitored: boolean;
  status: string | null;
  quality: string | null;
  qualityKind: 'file' | 'profile';
  rootFolder: string | null;
  arrSizeBytes: number;
  tags: string[];
}

/** Replace the arr_items cache atomically (small dataset; avoids stale).
 *  `preserveInstanceIds` keeps rows belonging to instances that failed this
 *  run (their fresh data is missing from `rows`, not gone from the arr). */
export function replaceArrItems(
  rows: ArrItemInput[],
  preserveInstanceIds: string[] = []
): number {
  const db = getDb();
  const ins = db.prepare(
    `INSERT INTO arr_items
       (rating_key, source, instance_id, instance_name, arr_id, monitored, status,
        quality, quality_kind, root_folder, arr_size_bytes, tags, last_synced)
     VALUES (@rating_key, @source, @instance_id, @instance_name, @arr_id, @monitored,
        @status, @quality, @quality_kind, @root_folder, @arr_size_bytes, @tags, @ts)
     ON CONFLICT(rating_key) DO UPDATE SET
       source=excluded.source, instance_id=excluded.instance_id,
       instance_name=excluded.instance_name, arr_id=excluded.arr_id,
       monitored=excluded.monitored, status=excluded.status, quality=excluded.quality,
       quality_kind=excluded.quality_kind, root_folder=excluded.root_folder,
       arr_size_bytes=excluded.arr_size_bytes, tags=excluded.tags,
       last_synced=excluded.last_synced`
  );
  const del = preserveInstanceIds.length
    ? db.prepare(
        `DELETE FROM arr_items WHERE instance_id NOT IN (${preserveInstanceIds
          .map(() => '?')
          .join(',')})`
      )
    : db.prepare('DELETE FROM arr_items');
  const ts = now();
  db.transaction(() => {
    del.run(...preserveInstanceIds);
    for (const r of rows) {
      ins.run({
        rating_key: r.ratingKey,
        source: r.source,
        instance_id: r.instanceId,
        instance_name: r.instanceName,
        arr_id: r.arrId,
        monitored: r.monitored ? 1 : 0,
        status: r.status,
        quality: r.quality,
        quality_kind: r.qualityKind,
        root_folder: r.rootFolder,
        arr_size_bytes: r.arrSizeBytes,
        tags: JSON.stringify(r.tags ?? []),
        ts,
      });
    }
  })();
  return rows.length;
}

/** Clear the Sonarr/Radarr cache (rebuilt by the 'arr' job). */
export function clearArrItems(): number {
  const db = getDb();
  return db.transaction(() => {
    db.prepare("DELETE FROM source_freshness WHERE source = 'arr'").run();
    return db.prepare('DELETE FROM arr_items').run().changes;
  })();
}

/** Rating keys of non-removed media items by external id (for arr matching). The
 *  stored guid may be a CSV ("376459,407505") when Plex lists several ids for one
 *  item — split it so a Sonarr/Radarr id matching ANY of them resolves. `tvdb` is
 *  scoped to shows, `tmdb` to movies; `imdb` spans both (ids are globally unique). */
export function ratingKeysByGuid(kind: 'tvdb' | 'tmdb' | 'imdb'): Map<string, string> {
  const col = kind === 'tvdb' ? 'guid_tvdb' : kind === 'tmdb' ? 'guid_tmdb' : 'guid_imdb';
  const kindFilter =
    kind === 'tvdb' ? 'show' : kind === 'tmdb' ? 'movie' : null; // imdb: any kind
  const where = kindFilter
    ? `removed = 0 AND library_kind = @kind AND ${col} IS NOT NULL`
    : `removed = 0 AND ${col} IS NOT NULL`;
  const rows = getDb()
    .prepare(`SELECT rating_key, ${col} AS guid FROM media_items WHERE ${where}`)
    .all(kindFilter ? { kind: kindFilter } : {}) as {
    rating_key: string;
    guid: string;
  }[];
  const map = new Map<string, string>();
  for (const r of rows) {
    for (const id of String(r.guid).split(',')) {
      const t = id.trim();
      if (t && !map.has(t)) map.set(t, r.rating_key); // first item to claim an id wins
    }
  }
  return map;
}

/** Sonarr/Radarr "monitored" filter (reused by queryLibrary's arr filters). */
export type ArrMonitored = 'all' | 'monitored' | 'unmonitored';

/** Distinct filter values for the Browse arr filter dropdowns. */
export function arrFacets(): {
  instances: { id: string; name: string; source: string }[];
  tags: string[];
  qualities: string[];
  statuses: string[];
} {
  const db = getDb();
  const instances = db
    .prepare(
      `SELECT DISTINCT instance_id AS id, instance_name AS name, source
       FROM arr_items ORDER BY source, name`
    )
    .all() as { id: string; name: string; source: string }[];
  const tags = (
    db
      .prepare(
        `SELECT DISTINCT value AS tag FROM arr_items,
           json_each(COALESCE(arr_items.tags, '[]'))
         ORDER BY value COLLATE NOCASE`
      )
      .all() as { tag: string }[]
  ).map((r) => r.tag);
  const qualities = (
    db
      .prepare(
        `SELECT DISTINCT quality FROM arr_items
         WHERE quality IS NOT NULL AND quality <> '' ORDER BY quality`
      )
      .all() as { quality: string }[]
  ).map((r) => r.quality);
  const statuses = (
    db
      .prepare(
        `SELECT DISTINCT status FROM arr_items
         WHERE status IS NOT NULL AND status <> '' ORDER BY status`
      )
      .all() as { status: string }[]
  ).map((r) => r.status);
  return { instances, tags, qualities, statuses };
}

// --- Match health (Sonarr/Radarr titles with no Plex match) ---

export interface ArrUnmatchedInput {
  source: string;
  instanceId: string;
  instanceName: string;
  title: string;
  extKind: 'tvdb' | 'tmdb';
  extId: string;
  /** On-disk size in *arr. Only "downloaded" titles (size > 0) are recorded. */
  sizeBytes: number;
}
export interface ArrUnmatchedRow extends ArrUnmatchedInput {
  lastSynced: number;
}

/** Replace the unmatched-arr list atomically (rebuilt by the 'arr' job).
 *  `preserveInstanceIds` keeps rows of instances that failed this run. */
export function replaceArrUnmatched(
  rows: ArrUnmatchedInput[],
  preserveInstanceIds: string[] = []
): number {
  const db = getDb();
  const ins = db.prepare(
    `INSERT INTO arr_unmatched (source, instance_id, instance_name, title, ext_kind, ext_id, size_bytes, last_synced)
     VALUES (@source, @instanceId, @instanceName, @title, @extKind, @extId, @sizeBytes, @ts)`
  );
  const del = preserveInstanceIds.length
    ? db.prepare(
        `DELETE FROM arr_unmatched WHERE instance_id NOT IN (${preserveInstanceIds
          .map(() => '?')
          .join(',')})`
      )
    : db.prepare('DELETE FROM arr_unmatched');
  const ts = now();
  db.transaction(() => {
    del.run(...preserveInstanceIds);
    for (const r of rows) ins.run({ ...r, ts });
  })();
  return rows.length;
}

export function clearArrUnmatched(): number {
  const db = getDb();
  return db.transaction(() => {
    db.prepare("DELETE FROM source_freshness WHERE source = 'arr'").run();
    return db.prepare('DELETE FROM arr_unmatched').run().changes;
  })();
}

/** Unmatched titles, largest first (so the biggest orphaned downloads lead). */
export function getArrUnmatched(): ArrUnmatchedRow[] {
  const rows = getDb()
    .prepare(
      `SELECT source, instance_id, instance_name, title, ext_kind, ext_id, size_bytes, last_synced
       FROM arr_unmatched ORDER BY size_bytes DESC, title COLLATE NOCASE`
    )
    .all() as {
    source: string;
    instance_id: string;
    instance_name: string;
    title: string;
    ext_kind: 'tvdb' | 'tmdb';
    ext_id: string;
    size_bytes: number;
    last_synced: number;
  }[];
  return rows.map((r) => ({
    source: r.source,
    instanceId: r.instance_id,
    instanceName: r.instance_name,
    title: r.title,
    extKind: r.ext_kind,
    extId: r.ext_id,
    sizeBytes: r.size_bytes,
    lastSynced: r.last_synced,
  }));
}

/** Managed, non-removed Plex items with no external id (so they can never match
 *  Sonarr/Radarr): counts per kind + a small sample of titles. */
export function mediaMissingExternalIds(): {
  shows: number;
  movies: number;
  sample: { title: string; kind: string }[];
} {
  const db = getDb();
  // An item can match if it has its kind's id OR an imdb id — so "no id" means
  // BOTH are null (truly unmatchable by Sonarr/Radarr).
  const count = (kind: 'show' | 'movie', col: string) =>
    (
      db
        .prepare(
          `SELECT COUNT(*) AS n FROM media_items
           WHERE removed = 0 AND library_kind = @kind
             AND ${col} IS NULL AND guid_imdb IS NULL`
        )
        .get({ kind }) as { n: number }
    ).n;
  const sample = db
    .prepare(
      `SELECT title, library_kind AS kind FROM media_items
       WHERE removed = 0 AND guid_imdb IS NULL AND (
         (library_kind = 'show' AND guid_tvdb IS NULL) OR
         (library_kind = 'movie' AND guid_tmdb IS NULL))
       ORDER BY size_bytes DESC LIMIT 20`
    )
    .all() as { title: string; kind: string }[];
  return { shows: count('show', 'guid_tvdb'), movies: count('movie', 'guid_tmdb'), sample };
}

// ---------------------------------------------------------------------------
// Sonarr archive execution targets + durable audit runs
// ---------------------------------------------------------------------------

export interface ArchiveTarget {
  ratingKey: string;
  title: string;
  sectionId: string;
  year: number | null;
  libraryKind: LibraryKind;
  guidTvdb: string | null;
  guidImdb: string | null;
  keptByAnyone: boolean;
  effectiveMode: ReleaseMode;
  requestedModes: ReleaseMode[];
  instanceId: string | null;
  instanceName: string | null;
  arrId: number | null;
  observationStatus?: 'waiting_for_sync' | 'observing' | 'ready';
  firstEligibleAt?: number | null;
  dueAt?: number | null;
}

/** Running series can only archive existing files. For other titles,
 * remove_title blocks Keeparr from deleting files when users chose different modes. */
export function getArchiveTarget(ratingKey: string): ArchiveTarget | null {
  const row = getDb()
    .prepare(
      `SELECT m.rating_key, m.title, m.section_id, m.year, m.library_kind, m.guid_tvdb, m.guid_imdb,
              EXISTS (SELECT 1 FROM keeps k WHERE k.rating_key = m.rating_key) AS kept,
              a.instance_id, a.instance_name, a.arr_id,
              GROUP_CONCAT(DISTINCT ud.release_mode) AS modes
         FROM media_items m
         JOIN user_deletes ud ON ud.rating_key = m.rating_key
         LEFT JOIN arr_items a ON a.rating_key = m.rating_key AND a.source = 'sonarr'
        WHERE m.rating_key = ? AND m.removed = 0
        GROUP BY m.rating_key`
    )
    .get(ratingKey) as
    | {
        rating_key: string;
        title: string;
        section_id: string;
        year: number | null;
        library_kind: LibraryKind;
        guid_tvdb: string | null;
        guid_imdb: string | null;
        kept: number;
        instance_id: string | null;
        instance_name: string | null;
        arr_id: number | null;
        modes: string;
      }
    | undefined;
  if (!row) return null;
  const requestedModes = row.modes.split(',').filter(Boolean) as ReleaseMode[];
  const effectiveMode: ReleaseMode = returningSeriesIds().has(ratingKey)
    ? 'archive_existing'
    : requestedModes.includes('remove_title')
      ? 'remove_title'
      : requestedModes.includes('archive_existing')
        ? 'archive_existing'
        : 'archive_completed';
  return {
    ratingKey: row.rating_key,
    title: row.title,
    sectionId: row.section_id,
    year: row.year,
    libraryKind: row.library_kind,
    guidTvdb: row.guid_tvdb,
    guidImdb: row.guid_imdb,
    keptByAnyone: !!row.kept,
    effectiveMode,
    requestedModes,
    instanceId: row.instance_id,
    instanceName: row.instance_name,
    arrId: row.arr_id,
  };
}

export function listArchiveTargets(): ArchiveTarget[] {
  const keys = getDb()
    .prepare(
      `SELECT rating_key, MAX(marked_at) AS latest
         FROM user_deletes
        WHERE release_mode IN ('archive_existing', 'archive_completed')
           OR rating_key IN (SELECT rating_key FROM arr_items WHERE source = 'sonarr'
                AND LOWER(TRIM(status)) IN ('returning', 'returning series', 'continuing'))
        GROUP BY rating_key
        ORDER BY latest DESC`
    )
    .all() as { rating_key: string }[];
  return keys
    .map((row) => getArchiveTarget(row.rating_key))
    .filter((value): value is ArchiveTarget => value !== null);
}

/** Read-only queue: current rules AND their persisted observation clock must
 * still match. Callers must additionally require trusted watch data. */
export function automaticArchiveTargets(
  at: number, rules: MaintainerrAutomaticRules, sectionId: string, includeObserving = false,
  watchAgeDays = 180
): ArchiveTarget[] {
  const returning = returningSeriesIds();
  const clocks = new Map(maintainerrRuleTracking().map((row) =>
    [`${row.ratingKey}\0${row.rule}`, row.firstEligibleAt]));
  const targets = new Map<string, ArchiveTarget>();
  for (const item of maintainerrAutomaticRuleMatches(at, rules, watchAgeDays)) {
    if (!returning.has(item.rating_key) || item.section_id !== sectionId) continue;
    const first = clocks.get(`${item.rating_key}\0${item.rule}`);
    const dueAt = first === undefined ? null : first + rules.show.observationDays * 86400;
    const observationStatus = dueAt === null ? 'waiting_for_sync' : dueAt > at ? 'observing' : 'ready';
    if (!includeObserving && observationStatus !== 'ready') continue;
    const previous = targets.get(item.rating_key);
    if (previous && previous.dueAt !== null && previous.dueAt !== undefined &&
        (dueAt === null || previous.dueAt <= dueAt)) continue;
    const arr = getDb().prepare(
      `SELECT instance_id, instance_name, arr_id FROM arr_items
        WHERE rating_key = ? AND source = 'sonarr'`
    ).get(item.rating_key) as { instance_id: string; instance_name: string; arr_id: number };
    targets.set(item.rating_key, {
      ratingKey: item.rating_key, title: item.title, sectionId: item.section_id,
      year: item.year, libraryKind: 'show', guidTvdb: item.guid_tvdb,
      guidImdb: null, keptByAnyone: false,
      effectiveMode: 'archive_existing', requestedModes: [],
      instanceId: arr.instance_id, instanceName: arr.instance_name, arrId: arr.arr_id,
      observationStatus, firstEligibleAt: first ?? null, dueAt,
    });
  }
  return [...targets.values()];
}

export interface ArchiveRunRow {
  id: string;
  ratingKey: string;
  requestedBy: string;
  releaseMode: ReleaseMode;
  status: string;
  instanceId: string | null;
  arrId: number | null;
  planHash: string | null;
  preview: unknown;
  result: unknown | null;
  createdAt: number;
  executedAt: number | null;
}

interface ArchiveRunDbRow {
  id: string;
  rating_key: string;
  requested_by: string;
  release_mode: ReleaseMode;
  status: string;
  instance_id: string | null;
  arr_id: number | null;
  plan_hash: string | null;
  preview_json: string;
  result_json: string | null;
  created_at: number;
  executed_at: number | null;
}

function mapArchiveRun(row: ArchiveRunDbRow): ArchiveRunRow {
  return {
    id: row.id,
    ratingKey: row.rating_key,
    requestedBy: row.requested_by,
    releaseMode: row.release_mode,
    status: row.status,
    instanceId: row.instance_id,
    arrId: row.arr_id,
    planHash: row.plan_hash,
    preview: JSON.parse(row.preview_json),
    result: row.result_json ? JSON.parse(row.result_json) : null,
    createdAt: row.created_at,
    executedAt: row.executed_at,
  };
}

export function createArchiveRun(input: {
  id: string;
  ratingKey: string;
  requestedBy: string;
  releaseMode: ReleaseMode;
  status: string;
  instanceId: string | null;
  arrId: number | null;
  planHash: string | null;
  preview: unknown;
}): ArchiveRunRow {
  getDb()
    .prepare(
      `INSERT INTO archive_runs
         (id, rating_key, requested_by, release_mode, status, instance_id, arr_id,
          plan_hash, preview_json, created_at)
       VALUES (@id, @ratingKey, @requestedBy, @releaseMode, @status, @instanceId,
          @arrId, @planHash, @previewJson, @createdAt)`
    )
    .run({
      ...input,
      previewJson: JSON.stringify(input.preview),
      createdAt: now(),
    });
  return getArchiveRun(input.id)!;
}

export function getArchiveRun(id: string): ArchiveRunRow | null {
  const row = getDb().prepare('SELECT * FROM archive_runs WHERE id = ?').get(id) as
    | ArchiveRunDbRow
    | undefined;
  return row ? mapArchiveRun(row) : null;
}

/** Atomically make a preview single-use before any Sonarr write begins. */
export function claimArchiveRun(id: string): boolean {
  return (
    getDb()
      .prepare(`UPDATE archive_runs SET status = 'executing' WHERE id = ? AND status = 'previewed'
        AND NOT EXISTS (SELECT 1 FROM archive_runs AS other
          WHERE other.id <> archive_runs.id AND other.status IN ('executing', 'needs_review')
            AND (other.rating_key = archive_runs.rating_key OR
              (other.instance_id = archive_runs.instance_id AND other.arr_id = archive_runs.arr_id)))`)
      .run(id).changes > 0
  );
}

export function recordArchiveProgress(id: string, result: unknown): void {
  getDb().prepare(`UPDATE archive_runs SET result_json = ? WHERE id = ? AND status = 'executing'`)
    .run(JSON.stringify(result), id);
}

export function finishArchiveRun(id: string, status: string, result: unknown): void {
  getDb()
    .prepare(
      `UPDATE archive_runs SET status = ?, result_json = ?, executed_at = ? WHERE id = ?`
    )
    .run(status, JSON.stringify(result), now(), id);
}

export function recentArchiveRuns(limit = 50): ArchiveRunRow[] {
  return (
    getDb()
      .prepare('SELECT * FROM archive_runs ORDER BY created_at DESC, id DESC LIMIT ?')
      .all(limit) as ArchiveRunDbRow[]
  ).map(mapArchiveRun);
}

/** Locks are operational state, not limited by the audit history window. */
export function archiveRunLocks(): ArchiveRunRow[] {
  return (getDb().prepare(`SELECT * FROM archive_runs
    WHERE status IN ('executing', 'needs_review') ORDER BY created_at DESC, id DESC`)
    .all() as ArchiveRunDbRow[]).map(mapArchiveRun);
}

/** Called at process startup, before jobs begin. Preserve all valid phase evidence. */
export function markInterruptedArchiveRuns(): number {
  return getDb().prepare(`UPDATE archive_runs SET status = 'needs_review',
    result_json = json_set(
      CASE WHEN json_valid(result_json) THEN
        CASE WHEN json_type(result_json) = 'object' THEN result_json ELSE '{}' END
      ELSE '{}' END,
      '$.reason', 'archive_interrupted', '$.interruptedAt', ?)
    WHERE status = 'executing'`).run(now()).changes;
}

export type ArchiveEpisodeStatus =
  | 'prepared'
  | 'archived'
  | 'restoring'
  | 'restored'
  | 'failed';

export interface ArchiveEpisodeRow {
  episodeId: number;
  instanceId: string;
  ratingKey: string;
  sectionId: string;
  seriesId: number;
  seriesTitle: string;
  seasonNumber: number;
  episodeNumber: number;
  episodeTitle: string | null;
  originalFileId: number;
  originalPath: string | null;
  originalRelativePath: string | null;
  placeholderPath: string;
  placeholderRelPath: string;
  plexPlaceholderPath: string | null;
  status: ArchiveEpisodeStatus;
  archivedAt: number | null;
  restoreRequestedAt: number | null;
  restoredAt: number | null;
  lastError: string | null;
  updatedAt: number;
}

interface ArchiveEpisodeDbRow {
  episode_id: number;
  instance_id: string;
  rating_key: string;
  section_id: string;
  series_id: number;
  series_title: string;
  season_number: number;
  episode_number: number;
  episode_title: string | null;
  original_file_id: number;
  original_path: string | null;
  original_relative_path: string | null;
  placeholder_path: string;
  placeholder_rel_path: string;
  plex_placeholder_path: string | null;
  status: ArchiveEpisodeStatus;
  archived_at: number | null;
  restore_requested_at: number | null;
  restored_at: number | null;
  last_error: string | null;
  updated_at: number;
}

function mapArchiveEpisode(row: ArchiveEpisodeDbRow): ArchiveEpisodeRow {
  return {
    episodeId: row.episode_id,
    instanceId: row.instance_id,
    ratingKey: row.rating_key,
    sectionId: row.section_id,
    seriesId: row.series_id,
    seriesTitle: row.series_title,
    seasonNumber: row.season_number,
    episodeNumber: row.episode_number,
    episodeTitle: row.episode_title,
    originalFileId: row.original_file_id,
    originalPath: row.original_path,
    originalRelativePath: row.original_relative_path,
    placeholderPath: row.placeholder_path,
    placeholderRelPath: row.placeholder_rel_path,
    plexPlaceholderPath: row.plex_placeholder_path,
    status: row.status,
    archivedAt: row.archived_at,
    restoreRequestedAt: row.restore_requested_at,
    restoredAt: row.restored_at,
    lastError: row.last_error,
    updatedAt: row.updated_at,
  };
}

export function replacePreparedArchiveEpisodes(rows: Omit<ArchiveEpisodeRow,
  'status' | 'archivedAt' | 'restoreRequestedAt' | 'restoredAt' | 'lastError' | 'updatedAt'>[]): void {
  const db = getDb();
  const insert = db.prepare(`
    INSERT INTO archive_episodes
      (episode_id, instance_id, rating_key, section_id, series_id, series_title,
       season_number, episode_number, episode_title, original_file_id, original_path,
       original_relative_path, placeholder_path, placeholder_rel_path,
       plex_placeholder_path, status, updated_at)
    VALUES (@episodeId, @instanceId, @ratingKey, @sectionId, @seriesId, @seriesTitle,
       @seasonNumber, @episodeNumber, @episodeTitle, @originalFileId, @originalPath,
       @originalRelativePath, @placeholderPath, @placeholderRelPath,
       @plexPlaceholderPath, 'prepared', @updatedAt)
    ON CONFLICT(instance_id, episode_id) DO UPDATE SET
      rating_key=excluded.rating_key, section_id=excluded.section_id,
      series_id=excluded.series_id, series_title=excluded.series_title,
      season_number=excluded.season_number, episode_number=excluded.episode_number,
      episode_title=excluded.episode_title, original_file_id=excluded.original_file_id,
      original_path=excluded.original_path,
      original_relative_path=excluded.original_relative_path,
      placeholder_path=excluded.placeholder_path,
      placeholder_rel_path=excluded.placeholder_rel_path,
      plex_placeholder_path=excluded.plex_placeholder_path,
      status='prepared', archived_at=NULL, restore_requested_at=NULL,
      restored_at=NULL, last_error=NULL, updated_at=excluded.updated_at
    WHERE archive_episodes.status IN ('prepared', 'failed', 'restored')
  `);
  db.transaction(() => {
    for (const row of rows) insert.run({ ...row, updatedAt: now() });
  })();
}

export function setArchiveEpisodesStatus(
  instanceId: string,
  episodeIds: number[],
  status: ArchiveEpisodeStatus,
  error: string | null = null
): void {
  if (episodeIds.length === 0) return;
  const placeholders = episodeIds.map(() => '?').join(',');
  const timestampColumn = status === 'archived' ? ', archived_at = ?' :
    status === 'restored' ? ', restored_at = ?' : '';
  const params: unknown[] = [status, error, now()];
  if (timestampColumn) params.push(now());
  params.push(instanceId, ...episodeIds);
  getDb().prepare(
    `UPDATE archive_episodes SET status = ?, last_error = ?, updated_at = ?${timestampColumn}
      WHERE instance_id = ? AND episode_id IN (${placeholders})`
  ).run(...params);
}

export function updateArchiveEpisodePlaceholderPaths(
  instanceId: string,
  episodeIds: number[],
  paths: {
    placeholderPath: string;
    placeholderRelPath: string;
    plexPlaceholderPath: string | null;
  }
): void {
  if (episodeIds.length === 0) return;
  getDb().prepare(
    `UPDATE archive_episodes
       SET placeholder_path = ?, placeholder_rel_path = ?, plex_placeholder_path = ?, updated_at = ?
     WHERE instance_id = ? AND episode_id IN (${episodeIds.map(() => '?').join(',')})`
  ).run(
    paths.placeholderPath,
    paths.placeholderRelPath,
    paths.plexPlaceholderPath,
    now(),
    instanceId,
    ...episodeIds
  );
}

export function listArchiveEpisodes(options: {
  ratingKey?: string;
  statuses?: ArchiveEpisodeStatus[];
} = {}): ArchiveEpisodeRow[] {
  const where: string[] = [];
  const params: unknown[] = [];
  if (options.ratingKey) {
    where.push('rating_key = ?');
    params.push(options.ratingKey);
  }
  if (options.statuses?.length) {
    where.push(`status IN (${options.statuses.map(() => '?').join(',')})`);
    params.push(...options.statuses);
  }
  return (getDb().prepare(
    `SELECT * FROM archive_episodes ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
     ORDER BY series_title COLLATE NOCASE, season_number, episode_number`
  ).all(...params) as ArchiveEpisodeDbRow[]).map(mapArchiveEpisode);
}

export function claimArchiveRestoreByEpisodes(
  instanceId: string,
  episodeIds: number[]
): ArchiveEpisodeRow[] {
  if (episodeIds.length === 0) return [];
  const db = getDb();
  const placeholders = episodeIds.map(() => '?').join(',');
  return db.transaction(() => {
    const selected = db.prepare(
      `SELECT original_file_id FROM archive_episodes WHERE instance_id = ?
       AND episode_id IN (${placeholders}) AND status = 'archived'`
    ).all(instanceId, ...episodeIds) as { original_file_id: number }[];
    const fileIds = [...new Set(selected.map((row) => row.original_file_id))];
    if (fileIds.length === 0) return [];
    const filePlaceholders = fileIds.map(() => '?').join(',');
    const rows = db.prepare(
      `SELECT * FROM archive_episodes WHERE instance_id = ?
       AND original_file_id IN (${filePlaceholders}) AND status = 'archived'`
    ).all(instanceId, ...fileIds) as ArchiveEpisodeDbRow[];
    if (rows.length === 0) return [];
    const ids = rows.map((row) => row.episode_id);
    db.prepare(
      `UPDATE archive_episodes SET status='restoring', restore_requested_at=?,
       last_error=NULL, updated_at=? WHERE instance_id=?
       AND episode_id IN (${ids.map(() => '?').join(',')}) AND status='archived'`
    ).run(now(), now(), instanceId, ...ids);
    return rows.map((row) => mapArchiveEpisode({
      ...row, status: 'restoring', restore_requested_at: now(), updated_at: now(),
    }));
  })();
}

export function failRestoringArchiveEpisodes(
  instanceId: string,
  episodeIds: number[],
  error: string
): void {
  if (episodeIds.length === 0) return;
  getDb().prepare(
    `UPDATE archive_episodes SET status='archived', last_error=?, updated_at=?
     WHERE instance_id=? AND episode_id IN (${episodeIds.map(() => '?').join(',')})
     AND status='restoring'`
  ).run(error, now(), instanceId, ...episodeIds);
}

export function findArchivedEpisodesByPlexPath(plexPath: string): ArchiveEpisodeRow[] {
  return (getDb().prepare(
    `SELECT * FROM archive_episodes
     WHERE plex_placeholder_path = ? AND status = 'archived'
     ORDER BY episode_id`
  ).all(plexPath) as ArchiveEpisodeDbRow[]).map(mapArchiveEpisode);
}

export function restoringEpisodesForSeries(
  instanceId: string,
  seriesId: number
): ArchiveEpisodeRow[] {
  return (getDb().prepare(
    `SELECT * FROM archive_episodes WHERE instance_id=? AND series_id=?
     AND status='restoring' ORDER BY episode_id`
  ).all(instanceId, seriesId) as ArchiveEpisodeDbRow[]).map(mapArchiveEpisode);
}

/** Count of arr-matched titles (rows in arr_items). */
export function arrMatchedCount(): number {
  return (getDb().prepare('SELECT COUNT(*) AS n FROM arr_items').get() as { n: number }).n;
}

// --- Reclaim-by-quality breakdown (Big Picture) ---

export interface QualitySummaryRow {
  quality: string;
  titles: number;
  bytes: number;
  reclaimableBytes: number; // not kept by anyone
  unwatchedBytes: number; // never watched by anyone
}

const notKeptExpr =
  'NOT EXISTS (SELECT 1 FROM keeps k WHERE k.rating_key = m.rating_key)';
const notWatchedAnyExpr =
  'NOT EXISTS (SELECT 1 FROM watch_history w WHERE w.rating_key = m.rating_key)';

/** Per-quality aggregate over arr-matched, non-removed media. */
export function arrQualitySummary(): QualitySummaryRow[] {
  return getDb()
    .prepare(
      `SELECT COALESCE(a.quality, 'Unknown') AS quality,
              COUNT(*) AS titles,
              COALESCE(SUM(m.size_bytes), 0) AS bytes,
              COALESCE(SUM(CASE WHEN ${notKeptExpr} THEN m.size_bytes ELSE 0 END), 0) AS reclaimableBytes,
              COALESCE(SUM(CASE WHEN ${notWatchedAnyExpr} THEN m.size_bytes ELSE 0 END), 0) AS unwatchedBytes
       FROM arr_items a
       JOIN media_items m ON m.rating_key = a.rating_key AND m.removed = 0
       GROUP BY COALESCE(a.quality, 'Unknown')`
    )
    .all() as QualitySummaryRow[];
}

/** Single aggregate for non-removed media with NO arr match ("Not in *arr"). */
export function unmatchedMediaSummary(): Omit<QualitySummaryRow, 'quality'> {
  return getDb()
    .prepare(
      `SELECT COUNT(*) AS titles,
              COALESCE(SUM(m.size_bytes), 0) AS bytes,
              COALESCE(SUM(CASE WHEN ${notKeptExpr} THEN m.size_bytes ELSE 0 END), 0) AS reclaimableBytes,
              COALESCE(SUM(CASE WHEN ${notWatchedAnyExpr} THEN m.size_bytes ELSE 0 END), 0) AS unwatchedBytes
       FROM media_items m
       WHERE m.removed = 0
         AND NOT EXISTS (SELECT 1 FROM arr_items a WHERE a.rating_key = m.rating_key)`
    )
    .get() as Omit<QualitySummaryRow, 'quality'>;
}

/** Map of existing (non-removed) show rating_key → current size_bytes. */
export function existingShowSizes(): Map<string, number> {
  const rows = getDb()
    .prepare(
      `SELECT rating_key, size_bytes FROM media_items
       WHERE removed = 0 AND library_kind = 'show'`
    )
    .all() as { rating_key: string; size_bytes: number }[];
  return new Map(rows.map((r) => [r.rating_key, r.size_bytes]));
}

/** Rating keys of all non-removed shows (for the size-recompute job). */
export function showRatingKeys(): string[] {
  const rows = getDb()
    .prepare(
      `SELECT rating_key FROM media_items WHERE removed = 0 AND library_kind = 'show'`
    )
    .all() as { rating_key: string }[];
  return rows.map((r) => r.rating_key);
}

/** Update a single item's size on disk (used by the size-recompute job). */
export function updateItemSize(ratingKey: string, sizeBytes: number): void {
  getDb()
    .prepare('UPDATE media_items SET size_bytes = ? WHERE rating_key = ?')
    .run(sizeBytes, ratingKey);
}
