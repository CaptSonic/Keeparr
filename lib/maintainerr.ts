import { createHash } from 'node:crypto';
import { protectedMovieRatings, type CachedMovieRating } from './rating-cache';
import { defaultRatingProtection } from './rating-protection';
import { getRadarrInstances } from './settings';
import { performance } from 'node:perf_hooks';
import { mapConcurrent } from './concurrency';
import { PreviewCache } from './preview-cache';
import { getDb } from './db';
import type { CollectionReadDiagnostics } from './collection-diagnostics';
import type { MaintainerrAutomaticRules } from './maintainerr-rules';
import {
  maintainerrMemberDetails,
  getAllSettings,
  latestWatchedAtByItem,
  listAutomationReleases,
  maintainerrArchiveExclusions,
  returningSeriesIds,
  maintainerrAutomaticRuleMatches,
  maintainerrRuleTracking,
  markedForDeleteItems,
  recentMaintainerrHistory,
  reconcileMaintainerrRuleTracking,
  recordMaintainerrHistory,
  type MaintainerrAutomaticRule,
} from './queries';
import {
  approveMaintainerrPlan,
  approveMaintainerrReadd,
  clearMaintainerrPlanApproval,
  consumeMaintainerrPlanApproval,
  consumeMaintainerrReaddApproval,
  getMaintainerrConfig,
  getMaintainerrApprovedPlanHash,
  getMaintainerrApprovedReadds,
  getMaintainerrManagedItems,
  getMediaServerType,
  getSiloProtection,
  getPlexBaseUrl,
  getServerToken,
  isMaintainerrReaddApproved,
  isMaintainerrConfigured,
  setMaintainerrManagedItems,
} from './settings';
import type { JobResult } from './sync';
import type { MaintainerrHistoryEvent } from './types';
import { getReclaimSignalReadiness } from './reclaim-readiness';
import { getBackend } from './mediaserver';
import { activePlaybackTitles } from './watch-source';
import { siloPlaybackProtection } from './silo';
import { pendingMemberships, journalMemberships, clearPendingMembership, type PendingMembership } from './maintainerr-journal';
import { plexCollectionHasMember } from './plex';
import { reportJobProgress, finishJobProgress } from './job-progress';
import { trackSonarrHandoff } from './sonarr-cleanup';

// Maintainerr's membership endpoint can take noticeably longer for large visible
// collections than its lightweight health endpoints. Keep a finite ceiling, but
// do not abort healthy local instances at the generic connector default of 15s.
const REQUEST_TIMEOUT_MS = 60_000;
const HISTORY_DEDUPE_SECONDS = 6 * 3600;
const MEMBERSHIP_BATCH_SIZE = 5;
class MaintainerrTimeoutError extends Error {}
// Interactive execution, adoption and scheduled execution share one mutation
// lock. Previews remain read-only and never reconcile the durable journal.
const mutationLocks = new WeakSet<ReturnType<typeof getDb>>();

async function withMembershipLock<T>(run: () => Promise<T>): Promise<T> {
  const db = getDb();
  if (mutationLocks.has(db)) throw new Error('Maintainerr mutation already running.');
  mutationLocks.add(db);
  try { return await run(); }
  finally { mutationLocks.delete(db); }
}
const MASS_CHANGE_MIN = 10;
const MASS_CHANGE_RATIO = 0.25;
const MASS_CHANGE_HARD_LIMIT = 50;

export interface MaintainerrCollection {
  id: number;
  title: string;
  type: 'movie' | 'show' | 'season' | 'episode';
  libraryId: string;
  arrAction: number;
  isActive: boolean;
  deleteAfterDays: number | null;
  keepInMaintainerrOnly: boolean;
  tagInArr: boolean;
}

interface MaintainerrRuleGroup {
  useRules?: boolean;
}

interface MaintainerrMember {
  mediaServerId: string;
}

function baseUrl(value: string): string {
  const parsed = new URL(value);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Maintainerr URL must use HTTP or HTTPS.');
  }
  return parsed.toString().replace(/\/$/, '');
}

async function maintainerrRequest(
  base: string,
  path: string,
  init?: RequestInit
): Promise<unknown> {
  let response: Response;
  try {
    response = await fetch(`${baseUrl(base)}${path}`, {
      ...init,
      headers: init?.body
        ? { 'Content-Type': 'application/json', ...init.headers }
        : init?.headers,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (error) {
    if (
      error instanceof DOMException &&
      (error.name === 'TimeoutError' || error.name === 'AbortError')
    ) {
      throw new MaintainerrTimeoutError(`Maintainerr ${path} timed out after 60 seconds.`);
    }
    throw error;
  }
  if (!response.ok) {
    throw new Error(`Maintainerr ${path} returned HTTP ${response.status}.`);
  }
  const text = await response.text();
  if (!text) return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new Error(`Maintainerr ${path} returned invalid JSON.`);
  }
}

function parseCollection(value: unknown): MaintainerrCollection | null {
  if (!value || typeof value !== 'object') return null;
  const row = value as Record<string, unknown>;
  const id = Number(row.id);
  const type = row.type;
  if (
    !Number.isSafeInteger(id) || id <= 0 ||
    typeof row.title !== 'string' ||
    typeof row.libraryId !== 'string' ||
    (type !== 'movie' && type !== 'show' && type !== 'season' && type !== 'episode') ||
    !Number.isInteger(Number(row.arrAction))
  ) return null;
  return {
    id,
    title: row.title,
    type,
    libraryId: row.libraryId,
    arrAction: Number(row.arrAction),
    isActive: row.isActive !== false,
    deleteAfterDays: row.deleteAfterDays == null ? null : Number(row.deleteAfterDays),
    keepInMaintainerrOnly: row.keepInMaintainerrOnly === true,
    tagInArr: row.tagInArr === true,
  };
}

export async function listMaintainerrCollections(url: string): Promise<MaintainerrCollection[]> {
  const body = await maintainerrRequest(url, '/api/collections/overlay-data');
  if (!Array.isArray(body)) {
    throw new Error('Maintainerr returned an invalid collection list.');
  }
  const collections = body.map(parseCollection);
  if (collections.some((c) => c === null)) {
    throw new Error('Maintainerr returned an unsupported collection record.');
  }
  return (collections as MaintainerrCollection[]).sort((a, b) =>
    a.title.localeCompare(b.title)
  );
}

export async function testMaintainerr(url: string): Promise<{
  ok: boolean;
  message: string;
  collections?: MaintainerrCollection[];
}> {
  try {
    const collections = await listMaintainerrCollections(url);
    return {
      ok: true,
      message: `Reached Maintainerr (${collections.length} collection(s)).`,
      collections,
    };
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) };
  }
}

async function ruleGroupForCollection(
  url: string,
  collectionId: number
): Promise<MaintainerrRuleGroup> {
  const body = await maintainerrRequest(url, `/api/rules/collection/${collectionId}`);
  if (!body || typeof body !== 'object') {
    throw new Error(`Maintainerr collection #${collectionId} has no rule group.`);
  }
  return body as MaintainerrRuleGroup;
}

async function collectionMembers(url: string, collectionId: number, init?: RequestInit): Promise<Set<string>> {
  const body = await maintainerrRequest(
    url,
    `/api/collections/media/?collectionId=${collectionId}`,
    init
  );
  if (!Array.isArray(body)) {
    throw new Error(`Maintainerr returned invalid members for collection #${collectionId}.`);
  }
  const ids = new Set<string>();
  for (const value of body) {
    if (!value || typeof value !== 'object') {
      throw new Error(`Maintainerr returned an invalid member for collection #${collectionId}.`);
    }
    const id = (value as Partial<MaintainerrMember>).mediaServerId;
    if (typeof id !== 'string' && typeof id !== 'number') {
      throw new Error(`Maintainerr returned an invalid media id for collection #${collectionId}.`);
    }
    ids.add(String(id));
  }
  return ids;
}

async function changeMembership(
  url: string,
  collectionId: number,
  ids: string[],
  action: 'add' | 'remove'
): Promise<void> {
  if (ids.length === 0) return;
  const media = ids.map((mediaServerId) => ({ mediaServerId }));
  await maintainerrRequest(url, `/api/collections/${action}`, {
    method: 'POST',
    body: JSON.stringify({ collectionId, media, ...(action === 'add' ? { manual: true } : {}) }),
  });
}

interface Target {
  collection: MaintainerrCollection & { type: 'movie' | 'show' };
  current: Set<string>;
  desired: Set<string>;
  managed: Set<string>;
  add: Set<string>;
  remove: Set<string>;
  approvedReadds: Set<string>;
}

interface MaintainerrCandidate {
  ratingKey: string;
  sectionId: string;
  libraryKind: 'movie' | 'show';
  title: string;
  year: number | null;
  source: 'requester' | 'campaign' | 'both' | 'automatic' | 'mixed';
  kept: boolean;
  explicitRelease: boolean;
  automaticRules: MaintainerrAutomaticRule[];
  firstEligibleAt: number | null;
  dueAt: number | null;
  automaticDueAt: Partial<Record<MaintainerrAutomaticRule, number>>;
}

export type MaintainerrPreviewStatus =
  | 'add'
  | 'remove'
  | 'managed'
  | 'manual'
  | 'blocked_keep'
  | 'blocked_collection'
  | 'blocked_rating'
  | 'blocked_recent'
  | 'tracking'
  | 'missing'
  | 'outside'
  | 'readd_blocked'
  | 'paused';

export interface MaintainerrPreviewItem {
  ratingKey: string;
  title: string;
  year: number | null;
  libraryKind: 'movie' | 'show';
  collectionId: number | null;
  collectionTitle: string | null;
  source: 'requester' | 'campaign' | 'both' | 'automatic' | 'mixed' | 'managed' | 'manual';
  status: MaintainerrPreviewStatus;
  reason: string;
  lastWatched: number | null;
  dueAt: number | null;
  ratings?: CachedMovieRating[];
  collectionBlockers?: Array<{ ratingKey: string; title: string; year: number | null; reason: string; ratings?: CachedMovieRating[] }>;
}

export interface MaintainerrPreviewCollection {
  id: number;
  title: string;
  type: 'movie' | 'show';
  selected: boolean;
  current: number;
  managed: number;
  desired: number;
  add: number;
  remove: number;
}

export interface MaintainerrPendingWrite {
  ratingKey: string;
  title: string | null;
  year: number | null;
  collectionId: number;
  collectionTitle: string | null;
  action: 'add' | 'remove';
}

export type MaintainerrJournalItem = MaintainerrPendingWrite & { intentId: string };
export type MaintainerrPendingCheck = 'applied' | 'not_applied' | 'inconsistent' | 'unverifiable';

function pendingIntentId(url: string, entry: PendingMembership): string {
  return createHash('sha256').update(JSON.stringify([
    url, entry.collectionId, entry.ratingKey, entry.action, entry.planHash, entry.nonce ?? [entry.createdAt, entry.rowId],
  ])).digest('hex');
}

function pendingWriteDetails(url: string): MaintainerrPendingWrite[] {
  const pending = pendingMemberships(url);
  const details = maintainerrMemberDetails(pending.map((entry) => entry.ratingKey));
  return pending.map((entry) => ({
    ratingKey: entry.ratingKey,
    title: details.get(entry.ratingKey)?.title ?? null,
    year: details.get(entry.ratingKey)?.year ?? null,
    collectionId: entry.collectionId,
    collectionTitle: null,
    action: entry.action,
  }));
}

/** Local-only diagnostic read, independent of live planning and preview caches. */
export function listMaintainerrPendingWrites(): MaintainerrJournalItem[] {
  const { url } = getMaintainerrConfig();
  const intents = pendingMemberships(url);
  const details = maintainerrMemberDetails(intents.map((entry) => entry.ratingKey));
  return intents.map((entry) => ({
    ratingKey: entry.ratingKey, title: details.get(entry.ratingKey)?.title ?? null,
    year: details.get(entry.ratingKey)?.year ?? null, collectionId: entry.collectionId,
    collectionTitle: null, action: entry.action, intentId: pendingIntentId(url, entry),
  }));
}

/** Inspect or explicitly close one exact intent. Never sends a remote write. */
export async function reviewMaintainerrPendingWrite(intentId: string, close: boolean): Promise<{
  status: MaintainerrPendingCheck | 'closed';
}> {
  return withMembershipLock(async () => {
    const { url } = getMaintainerrConfig();
    const findIntent = () => pendingMemberships(url).find((entry) => pendingIntentId(url, entry) === intentId);
    const entry = url ? findIntent() : undefined;
    if (!entry) throw new Error('Maintainerr pending intent is stale.');
    let status: MaintainerrPendingCheck;
    let collectionTitle: string;
    const backend = getMediaServerType();
    const plexUrl = getPlexBaseUrl();
    const token = getServerToken();
    try {
      const raw = await maintainerrRequest(url, `/api/collections/collection/${entry.collectionId}`, { cache: 'no-store' });
      if (!raw || typeof raw !== 'object') return { status: 'unverifiable' };
      const row = raw as Record<string, unknown>;
      const collection = parseCollection(row);
      if (!collection || collection.id !== entry.collectionId) return { status: 'unverifiable' };
      collectionTitle = collection.title;
      const present = (await collectionMembers(url, entry.collectionId, { cache: 'no-store' })).has(entry.ratingKey);
      // A retained link must still be checked even if internal-only was subsequently enabled.
      if (row.mediaServerId != null) {
        if (backend !== 'plex' || row.mediaServerType !== 'plex' || !plexUrl || !token ||
            typeof row.mediaServerId !== 'string' || !/^\d+$/.test(row.mediaServerId) ||
            !/^\d+$/.test(collection.libraryId) || !/^\d+$/.test(entry.ratingKey)) return { status: 'unverifiable' };
        const plexPresent = await plexCollectionHasMember(plexUrl, token, row.mediaServerId, collection.libraryId, entry.ratingKey);
        if (plexPresent !== present) return { status: 'inconsistent' };
      } else if (row.mediaServerId !== null || !collection.keepInMaintainerrOnly || row.manualCollection !== false) {
        return { status: 'unverifiable' };
      }
      status = present === (entry.action === 'add') ? 'applied' : 'not_applied';
    } catch {
      return { status: 'unverifiable' };
    }
    return getDb().transaction(() => {
      if (getMaintainerrConfig().url !== url || getMediaServerType() !== backend ||
          getPlexBaseUrl() !== plexUrl || getServerToken() !== token || !findIntent()) {
        throw new Error('Maintainerr pending intent is stale.');
      }
      if (!close || status !== 'not_applied') return { status };
      const item = maintainerrMemberDetails([entry.ratingKey]).get(entry.ratingKey);
      recordMaintainerrHistory({ eventType: 'pending_closed', action: 'close',
        reason: 'admin_closed_unapplied_intent', planHash: entry.planHash, ratingKey: entry.ratingKey,
        title: item?.title, year: item?.year, collectionId: entry.collectionId, collectionTitle });
      clearPendingMembership(url, entry.collectionId, entry.ratingKey);
      previewCaches.delete(getDb());
      return { status: 'closed' as const };
    })();
  });
}

export interface MaintainerrPreview {
  /** Display-only saved result; never accepted as execution authorization. */
  snapshot?: boolean;
  /** Open durable intents; informational only, GET never resolves these. */
  pendingWrites?: number;
  pendingWriteItems?: MaintainerrPendingWrite[];
  diagnostics?: {
    totalMs: number;
    inventoryMs: number;
    plexCollectionsMs: number;
    maintainerrMs: number;
    candidatesChecked: number;
    plexCollectionsRead: number;
    collectionReads?: CollectionReadDiagnostics;
  };
  generatedAt: number;
  paused: boolean;
  pauseReason: 'not_configured' | 'inventory_unavailable' | 'silo_unverifiable' | 'silo_preview_only' | null;
  previewOnly?: boolean;
  watchReady: boolean;
  watchAgeDays: number;
  observationDays: number;
  automaticRules: MaintainerrAutomaticRules;
  requesterReleases: number;
  campaignReleases: number;
  planHash: string;
  totalChanges: number;
  massBlocked: boolean;
  massApproved: boolean;
  history: MaintainerrHistoryEvent[];
  collections: MaintainerrPreviewCollection[];
  items: MaintainerrPreviewItem[];
  summary: Record<MaintainerrPreviewStatus, number>;
}

interface MaintainerrPlan {
  preview: MaintainerrPreview;
  targets: Target[];
  automaticMatches: Array<{ ratingKey: string; rule: MaintainerrAutomaticRule }>;
}

/**
 * Maintainerr receives explicit requester sign-offs, reviewed closed-campaign
 * releases, and matured automatic watch-rule matches. The global Keep veto stays
 * live for every source; duplicate titles collapse to one media-server id.
 */
function maintainerrCandidates(
  automaticMatches: ReturnType<typeof maintainerrAutomaticRuleMatches>,
  archiveExclusions: Set<string>,
  automaticRulesConfig: MaintainerrAutomaticRules,
  at: number
): {
  items: MaintainerrCandidate[];
  requesterReleases: number;
  campaignReleases: number;
} {
  const requester = markedForDeleteItems().filter(
    (item) => !archiveExclusions.has(item.ratingKey)
  );
  const campaign = listAutomationReleases().filter(
    (item) => !archiveExclusions.has(item.ratingKey)
  );
  const byId = new Map<string, MaintainerrCandidate>();
  for (const item of requester) {
    byId.set(item.ratingKey, {
      ratingKey: item.ratingKey,
      sectionId: item.sectionId,
      libraryKind: item.libraryKind,
      title: item.title,
      year: item.year,
      source: 'requester',
      kept: item.keptByAnyone,
      explicitRelease: true,
      automaticRules: [],
      firstEligibleAt: null,
      dueAt: null,
      automaticDueAt: {},
    });
  }
  for (const item of campaign) {
    const previous = byId.get(item.ratingKey);
    byId.set(item.ratingKey, {
      ratingKey: item.ratingKey,
      sectionId: item.sectionId,
      libraryKind: item.libraryKind,
      title: item.title,
      year: item.year,
      source: previous ? 'both' : 'campaign',
      kept: false,
      explicitRelease: true,
      automaticRules: previous?.automaticRules ?? [],
      firstEligibleAt: previous?.firstEligibleAt ?? null,
      dueAt: previous?.dueAt ?? null,
      automaticDueAt: previous?.automaticDueAt ?? {},
    });
  }
  const persisted = new Map(
    maintainerrRuleTracking().map((row) => [`${row.ratingKey}\0${row.rule}`, row])
  );
  for (const item of automaticMatches) {
    const previous = byId.get(item.rating_key);
    const tracking = persisted.get(`${item.rating_key}\0${item.rule}`);
    const firstEligibleAt = tracking?.firstEligibleAt ?? at;
    const dueAt = firstEligibleAt + automaticRulesConfig[item.library_kind].observationDays * 86400;
    const automaticRules = [...new Set([
      ...(previous?.automaticRules ?? []), item.rule,
    ])];
    const earliestFirst = previous?.firstEligibleAt == null
      ? firstEligibleAt
      : Math.min(previous.firstEligibleAt, firstEligibleAt);
    const earliestDue = previous?.dueAt == null ? dueAt : Math.min(previous.dueAt, dueAt);
    const automaticDueAt = {
      ...(previous?.automaticDueAt ?? {}),
      [item.rule]: dueAt,
    };
    byId.set(item.rating_key, {
      ratingKey: item.rating_key,
      sectionId: item.section_id,
      libraryKind: item.library_kind,
      title: item.title,
      year: item.year,
      source: previous
        ? previous.explicitRelease ? 'mixed' : 'automatic'
        : 'automatic',
      kept: previous?.kept ?? false,
      explicitRelease: previous?.explicitRelease ?? false,
      automaticRules,
      firstEligibleAt: earliestFirst,
      dueAt: earliestDue,
      automaticDueAt,
    });
  }
  return {
    items: [...byId.values()],
    requesterReleases: requester.filter((item) => !item.keptByAnyone).length,
    campaignReleases: campaign.length,
  };
}

async function liveInventoryCandidates(
  candidates: MaintainerrCandidate[]
): Promise<{ items: MaintainerrCandidate[]; missing: number; inventoryReady: boolean }> {
  if (candidates.length === 0) {
    return { items: [], missing: 0, inventoryReady: true };
  }
  try {
    const backend = getBackend();
    const availability = await mapConcurrent(candidates, 8,
      (item) => backend.itemExists(item.ratingKey, item.libraryKind));
    const items = candidates.filter((_, index) => availability[index]);
    return {
      items,
      missing: candidates.length - items.length,
      inventoryReady: true,
    };
  } catch {
    return { items: [], missing: 0, inventoryReady: false };
  }
}

const previewStatuses: MaintainerrPreviewStatus[] = [
  'blocked_rating',
  'add', 'remove', 'managed', 'manual', 'blocked_keep', 'blocked_collection',
  'blocked_recent', 'tracking', 'missing', 'outside', 'readd_blocked', 'paused',
];

function planHash(targets: Target[], maintainerrUrl = ''): string {
  const operations = targets
    .flatMap((target) => [
      ...[...target.add].map((ratingKey) => ({
        action: 'add', collectionId: target.collection.id,
        collectionType: target.collection.type,
        libraryId: target.collection.libraryId, ratingKey,
      })),
      ...[...target.remove].map((ratingKey) => ({
        action: 'remove', collectionId: target.collection.id,
        collectionType: target.collection.type,
        libraryId: target.collection.libraryId, ratingKey,
      })),
    ])
    .sort((a, b) =>
      a.collectionId - b.collectionId ||
      a.action.localeCompare(b.action) ||
      a.ratingKey.localeCompare(b.ratingKey)
    );
  return createHash('sha256')
    .update(JSON.stringify({ maintainerrUrl, operations }))
    .digest('hex');
}

function isMassChange(targets: Target[]): boolean {
  const total = targets.reduce((sum, target) => sum + target.add.size + target.remove.size, 0);
  if (total >= MASS_CHANGE_HARD_LIMIT) return true;
  return targets.some((target) => {
    const changes = target.add.size + target.remove.size;
    const baseline = Math.max(target.current.size, target.desired.size, 1);
    return changes >= MASS_CHANGE_MIN && changes / baseline >= MASS_CHANGE_RATIO;
  });
}

/** Build the exact reconciliation plan without mutating Maintainerr or ownership. */
async function buildMaintainerrPlan(): Promise<MaintainerrPlan> {
  const started = performance.now();
  const diagnostics = {
    totalMs: 0, inventoryMs: 0, plexCollectionsMs: 0, maintainerrMs: 0,
    candidatesChecked: 0, plexCollectionsRead: 0,
    collectionReads: {
      requests: 0, listingRequests: 0, metadataRequests: 0, memberRequests: 0,
      listingMs: 0, metadataMs: 0, memberMs: 0,
      collections: 0, ignoredCollections: 0, members: 0, slowest: [],
    } as CollectionReadDiagnostics,
  };
  async function timed<T>(
    phase: 'inventoryMs' | 'plexCollectionsMs' | 'maintainerrMs', read: () => Promise<T>
  ): Promise<T> {
    const start = performance.now();
    try { return await read(); }
    finally { diagnostics[phase] += Math.round(performance.now() - start); }
  }
  const config = getMaintainerrConfig();
  const managedState = getMaintainerrManagedItems();
  const generatedAt = Math.floor(Date.now() / 1000);
  const pending = pendingWriteDetails(config.url);
  if (!config.url || (!isMaintainerrConfigured() && Object.keys(managedState).length === 0)) {
    return {
      targets: [],
      automaticMatches: [],
      preview: {
        generatedAt,
        pendingWrites: pending.length,
        pendingWriteItems: pending,
        paused: true,
        pauseReason: 'not_configured',
        watchReady: getReclaimSignalReadiness().watch,
        watchAgeDays: config.watchAgeDays,
        observationDays: config.observationDays,
        automaticRules: config.automaticRules,
        requesterReleases: 0,
        campaignReleases: 0,
        planHash: planHash([], config.url),
        totalChanges: 0,
        massBlocked: false,
        massApproved: false,
        history: recentMaintainerrHistory(100),
        collections: [],
        items: [],
        summary: Object.fromEntries(
          previewStatuses.map((status) => [status, 0])
        ) as Record<MaintainerrPreviewStatus, number>,
      },
    };
  }
  if (
    config.enabled &&
    config.movieCollectionIds.some((id) => config.showCollectionIds.includes(id))
  ) {
    throw new Error('Maintainerr movie and show collections must be different.');
  }
  const selected = config.enabled
    ? [
        ...config.movieCollectionIds.map((id) => ({ id, kind: 'movie' as const })),
        ...config.showCollectionIds.map((id) => ({ id, kind: 'show' as const })),
      ]
    : [];
  const collections = new Map(
    (await timed('maintainerrMs', () => listMaintainerrCollections(config.url)))
      .map((collection) => [collection.id, collection])
  );
  const selectedLibraries = new Set(
    selected.flatMap(({ id, kind }) => {
      const collection = collections.get(id);
      return collection ? [`${kind}\0${collection.libraryId}`] : [];
    })
  );
  if (selectedLibraries.size !== selected.length) {
    throw new Error('Select exactly one Maintainerr collection per media library; a selected collection is missing or shares a library.');
  }
  const watchReady = getReclaimSignalReadiness().watch;
  const siloEnabled = getSiloProtection().enabled;
  const silo = await siloPlaybackProtection(generatedAt - Math.max(config.watchAgeDays,
    config.automaticRules.movie.globalDays, config.automaticRules.show.globalDays,
    config.automaticRules.movie.requesterDays, config.automaticRules.show.requesterDays) * 86400).catch(() => null);
  const siloActive = silo?.active ?? new Set<string>();
  const siloLatest = silo?.latest ?? new Map<string, number>();
  const siloReason = (ratingKey: string) => siloActive.has(ratingKey) ? 'silo_active_playback' : 'silo_recent_playback';
  // A cached history cannot prove that nobody started watching since its sync.
  // A failed live check aborts planning before membership/ownership writes.
  const plexActive = watchReady ? await activePlaybackTitles().catch((error: unknown) => {
    if (!siloEnabled) throw error;
    return null;
  }) : new Set<string>();
  const activeTitles = new Set(plexActive ?? []);
  for (const id of siloActive) activeTitles.add(id);
  const archiveExclusions = maintainerrArchiveExclusions();
  const returning = returningSeriesIds();
  const baseAutomaticMatches = watchReady
    ? maintainerrAutomaticRuleMatches(generatedAt, config.automaticRules, config.watchAgeDays).filter((item) =>
        !plexActive?.has(item.rating_key) &&
        selectedLibraries.has(`${item.library_kind}\0${item.section_id}`) &&
        (!archiveExclusions.has(item.rating_key) || returning.has(item.rating_key))
      )
    : [];
  const automaticRuleMatches = baseAutomaticMatches.filter((item) => !siloActive.has(item.rating_key) &&
    !silo?.unidentifiable.has(item.rating_key) &&
    (siloLatest.get(item.rating_key) ?? 0) <= generatedAt - (item.rule === 'global_unwatched_540d'
      ? config.automaticRules[item.library_kind].globalDays : config.automaticRules[item.library_kind].requesterDays) * 86400);
  const allowedAutomaticIds = new Set(automaticRuleMatches.map((item) => item.rating_key));
  const siloBlockedAutomaticIds = new Set(baseAutomaticMatches.filter((item) => !allowedAutomaticIds.has(item.rating_key))
    .map((item) => item.rating_key));
  const automaticMatches = automaticRuleMatches.map((item) => ({
    ratingKey: item.rating_key,
    rule: item.rule,
  }));
  const trackedCandidates = maintainerrCandidates(
    baseAutomaticMatches,
    archiveExclusions,
    config.automaticRules,
    generatedAt
  );
  const candidates = {
    ...trackedCandidates,
    items: trackedCandidates.items.filter((item) => !archiveExclusions.has(item.ratingKey)),
  };
  // Running series need live availability checks and observation clocks too,
  // even though they must never appear as full-title hand-off candidates.
  const selectedCandidates = trackedCandidates.items.filter((item) =>
    selectedLibraries.has(`${item.libraryKind}\0${item.sectionId}`)
  );
  const eligibleCandidates = selectedCandidates.filter((item) => !item.kept);
  const selectedById = new Map(selected.map((value) => [value.id, value.kind]));
  const targetIds = new Set([
    ...selected.map((value) => value.id),
    ...Object.keys(managedState)
      .map(Number)
      .filter((id) => Number.isSafeInteger(id) && id > 0),
  ]);
  async function readTargets(): Promise<Target[]> {
    return mapConcurrent([...targetIds], 2, async (collectionId): Promise<Target> => {
      const collection = collections.get(collectionId);
      if (!collection) throw new Error(`Maintainerr collection #${collectionId} was not found.`);
      if (collection.type !== 'movie' && collection.type !== 'show') {
        throw new Error(`Maintainerr collection “${collection.title}” has an unsupported media type.`);
      }
      const targetCollection = collection as MaintainerrCollection & { type: 'movie' | 'show' };
      const selectedKind = selectedById.get(collectionId);
      if (selectedKind && collection.type !== selectedKind) {
        throw new Error(`Maintainerr collection “${collection.title}” must contain ${selectedKind} items.`);
      }
      if (!collection.isActive) {
        throw new Error(`Maintainerr collection “${collection.title}” is inactive.`);
      }
      if (collection.tagInArr) {
        throw new Error(`Maintainerr sync blocked: disable *arr tagging for collection “${collection.title}”.`);
      }
      const [ruleGroup, current] = await Promise.all([
        ruleGroupForCollection(config.url, collection.id),
        collectionMembers(config.url, collection.id),
      ]);
      if (ruleGroup.useRules !== false) {
        throw new Error(`Maintainerr sync blocked: disable Use rules for collection “${collection.title}”.`);
      }
      return {
        collection: targetCollection, current, desired: new Set(),
        managed: new Set(managedState[String(collection.id)] ?? []),
        add: new Set(), remove: new Set(), approvedReadds: new Set(),
      };
    });
  }
  diagnostics.candidatesChecked = eligibleCandidates.length;
  // Collection protection and availability are independent reads. A failed
  // collection read is still uncertainty and freezes reconciliation below.
  const [inventory, collectionInventory, targets] = await Promise.all([
    timed('inventoryMs', () => liveInventoryCandidates(eligibleCandidates)),
    timed('plexCollectionsMs', async () => {
      try {
        const backend = getBackend();
        const groups: string[][] = [];
        if (backend.movieCollections) {
          const movieLibraries = new Set(selected.filter((item) => item.kind === 'movie')
            .map((item) => collections.get(item.id)?.libraryId)
            .filter((id): id is string => id !== undefined));
          // Collection reads already have a bounded per-library pool; do not
          // multiply that concurrency across libraries.
          for (const sectionId of movieLibraries) {
            // The hand-off destination is an operational queue, not a film
            // collection: protecting it would make its members veto each other.
            const excludedTitles = [...targetIds].map((id) => collections.get(id))
              .filter((collection) => collection?.type === 'movie' && collection.libraryId === sectionId)
              .map((collection) => collection!.title);
            groups.push(...await backend.movieCollections(sectionId, diagnostics.collectionReads, excludedTitles));
          }
        }
        diagnostics.plexCollectionsRead = groups.length;
        return { groups, ready: true };
      } catch {
        return { groups: [], ready: false };
      }
    }),
    timed('maintainerrMs', readTargets),
  ]);
  const inventoryIds = new Set(inventory.items.map((item) => item.ratingKey));
  const liveAutomaticMatches = automaticMatches.filter((item) => inventoryIds.has(item.ratingKey));
  const latest = latestWatchedAtByItem();
  for (const [id, at] of siloLatest) latest.set(id, Math.max(at, latest.get(id) ?? 0));
  for (const id of activeTitles) latest.set(id, generatedAt);
  const cutoff = generatedAt - config.watchAgeDays * 86400;
  const ratingProtected = protectedMovieRatings(config.ratingProtection ?? defaultRatingProtection(), getRadarrInstances().map((instance) => instance.id));
  const eligibleBeforeCollection = inventory.items.filter((item) => {
    if (silo?.unidentifiable.has(item.ratingKey)) return false;
    if (archiveExclusions.has(item.ratingKey)) return false;
    const watchedAt = latest.get(item.ratingKey);
    if (watchedAt != null && watchedAt > cutoff) return false;
    const explicitEligible = item.explicitRelease &&
      (watchedAt == null || watchedAt <= cutoff);
    const automaticEligible = !siloBlockedAutomaticIds.has(item.ratingKey) && item.dueAt !== null && item.dueAt <= generatedAt;
    return watchReady && (explicitEligible || (automaticEligible && !ratingProtected.has(item.ratingKey)));
  });
  const collectionBlocked = new Set<string>();
  const collectionCauses = new Map<string, Set<string>>();
  const collectionDetails = maintainerrMemberDetails([...new Set(collectionInventory.groups.flat())]);
  const collectionCandidates = new Map(candidates.items.map((item) => [item.ratingKey, item]));
  {
    const groups = collectionInventory.groups;
    const eligible = new Set(eligibleBeforeCollection.map((item) => item.ratingKey));
    for (const group of groups) for (const id of group) {
      if (!eligible.has(id)) collectionCauses.set(id, new Set([id]));
    }
    const explicit = new Set(eligibleBeforeCollection.filter((item) => {
      const watchedAt = latest.get(item.ratingKey);
      return item.explicitRelease && (watchedAt == null || watchedAt <= cutoff);
    }).map((item) => item.ratingKey));
    // A film can be in several collections. Propagate protection through
    // overlaps so every automatic member of a protected collection stays safe.
    let changed: boolean;
    do {
      changed = false;
      for (const group of groups) {
        if (group.every((id) => eligible.has(id))) continue;
        const causes = new Set(group.filter((id) => !eligible.has(id))
          .flatMap((id) => [...(collectionCauses.get(id) ?? [])]));
        for (const id of group) {
          collectionBlocked.add(id);
          const previous = collectionCauses.get(id) ?? new Set<string>();
          for (const cause of causes) {
            if (!previous.has(cause)) { previous.add(cause); changed = true; }
          }
          collectionCauses.set(id, previous);
          if (!explicit.has(id) && eligible.delete(id)) changed = true;
        }
      }
    } while (changed);
  }
  if (!collectionInventory.ready) inventory.inventoryReady = false;
  const desiredCandidates = eligibleBeforeCollection.filter((item) => {
    const watchedAt = latest.get(item.ratingKey);
    const explicitEligible = item.explicitRelease && (watchedAt == null || watchedAt <= cutoff);
    return explicitEligible || !collectionBlocked.has(item.ratingKey);
  });
  const desiredIds = new Set(desiredCandidates.map((item) => item.ratingKey));
  for (const target of targets) {
    const collection = target.collection;
    const selectedKind = selectedById.get(collection.id);
    target.desired = new Set(
      selectedKind
        ? desiredCandidates
            .filter((item) =>
              item.libraryKind === selectedKind && item.sectionId === collection.libraryId
            )
            .map((item) => item.ratingKey)
        : []
    );
  }

  for (const target of targets) {
    target.remove = new Set(
      [...target.current].filter((id) =>
        archiveExclusions.has(id) ||
        (target.managed.has(id) && !target.desired.has(id))
      )
    );
    for (const id of target.desired) {
      if (target.current.has(id)) continue;
      if (target.managed.has(id)) {
        if (isMaintainerrReaddApproved(target.collection.id, id)) {
          target.add.add(id);
          target.approvedReadds.add(id);
        }
        continue;
      }
      target.add.add(id);
    }
  }

  const unavailable = siloEnabled && (!silo || !plexActive);
  const paused = !inventory.inventoryReady || unavailable;
  const pauseReason = unavailable ? 'silo_unverifiable' : !inventory.inventoryReady ? 'inventory_unavailable' : null;
  const items: MaintainerrPreviewItem[] = [];
  const candidateById = new Map(candidates.items.map((item) => [item.ratingKey, item]));
  const targetByLibrary = new Map(
    targets
      .filter((target) => selectedById.has(target.collection.id))
      .map((target) => [
        `${target.collection.type}\0${target.collection.libraryId}`,
        target,
      ])
  );

  for (const item of candidates.items) {
    const selectedTarget = targetByLibrary.get(`${item.libraryKind}\0${item.sectionId}`);
    const ownedTarget = targets.find((target) => target.managed.has(item.ratingKey));
    const target = selectedTarget ?? ownedTarget;
    const managed = target?.managed.has(item.ratingKey) ?? false;
    const current = target?.current.has(item.ratingKey) ?? false;
    const lastWatched = latest.get(item.ratingKey) ?? null;
    const explicitEligible = item.explicitRelease &&
      (lastWatched === null || lastWatched <= cutoff);
    const automaticEligible = !siloBlockedAutomaticIds.has(item.ratingKey) && item.dueAt !== null && item.dueAt <= generatedAt;
    const maturedRules = item.automaticRules.filter((rule) =>
      (item.automaticDueAt[rule] ?? Number.POSITIVE_INFINITY) <= generatedAt
    );
    const automaticReason = maturedRules.length > 1
      ? 'automatic_rules_met'
      : maturedRules[0] === 'requester_unwatched_180d'
        ? 'requester_unwatched_180d'
        : 'global_unwatched_540d';
    let status: MaintainerrPreviewStatus;
    let reason: string;
    if (!selectedTarget && managed && current && !paused) {
      status = 'remove';
      reason = 'outside_selected_library';
    } else if (!selectedTarget) {
      status = 'outside';
      reason = 'outside_selected_library';
    } else if (paused) {
      status = 'paused';
      reason = pauseReason ?? 'inventory_unavailable';
    } else if (current && !managed) {
      status = 'manual';
      reason = 'existing_foreign_member';
    } else if (managed && current && !desiredIds.has(item.ratingKey)) {
      status = 'remove';
      reason = item.kept
        ? 'global_keep'
        : !explicitEligible && ratingProtected.has(item.ratingKey)
          ? 'rating_protected'
        : !watchReady
          ? 'watch_cache_untrusted'
          : !inventoryIds.has(item.ratingKey)
            ? 'missing_from_media_server'
            : collectionBlocked.has(item.ratingKey)
              ? 'plex_collection_protected'
              : 'watched_too_recently';
    } else if (item.kept) {
      status = 'blocked_keep';
      reason = 'global_keep';
    } else if (!explicitEligible && ratingProtected.has(item.ratingKey)) {
      status = 'blocked_rating';
      reason = 'rating_protected';
    } else if (!inventoryIds.has(item.ratingKey)) {
      status = 'missing';
      reason = 'missing_from_media_server';
    } else if (silo?.unidentifiable.has(item.ratingKey)) {
      status = 'paused';
      reason = 'silo_unverifiable';
    } else if (!watchReady) {
      status = 'paused';
      reason = 'watch_cache_untrusted';
    } else if ((lastWatched !== null && lastWatched > cutoff) || (!explicitEligible && siloBlockedAutomaticIds.has(item.ratingKey))) {
      status = 'blocked_recent';
      reason = siloActive.has(item.ratingKey) || siloBlockedAutomaticIds.has(item.ratingKey) || (siloLatest.get(item.ratingKey) ?? 0) > cutoff
        ? siloReason(item.ratingKey) : 'watched_too_recently';
    } else if (!explicitEligible && collectionBlocked.has(item.ratingKey)) {
      status = 'blocked_collection';
      reason = 'plex_collection_protected';
    } else if (!explicitEligible && !automaticEligible && item.automaticRules.length > 0) {
      status = 'tracking';
      reason = item.automaticRules.length > 1
        ? 'observing_automatic_rules'
        : item.automaticRules[0] === 'requester_unwatched_180d'
          ? 'observing_requester_unwatched_180d'
          : 'observing_global_unwatched_540d';
    } else if (!explicitEligible && !automaticEligible) {
      status = 'blocked_recent';
      reason = 'watched_too_recently';
    } else if (current && managed) {
      status = 'managed';
      reason = 'already_managed';
    } else if (managed && desiredIds.has(item.ratingKey) && !current &&
               !target?.approvedReadds.has(item.ratingKey)) {
      status = 'readd_blocked';
      reason = 'unexpected_remote_removal';
    } else {
      status = 'add';
      reason = target?.approvedReadds.has(item.ratingKey)
        ? 'readd_approved'
        : automaticEligible
          ? automaticReason
          : lastWatched === null
            ? 'never_watched'
            : 'watch_age_met';
    }
    items.push({
      ratingKey: item.ratingKey,
      title: item.title,
      year: item.year,
      libraryKind: item.libraryKind,
      collectionId: target?.collection.id ?? null,
      collectionTitle: target?.collection.title ?? null,
      source: item.source,
      status,
      reason,
      lastWatched,
      dueAt: item.dueAt,
      ...(reason === 'rating_protected' ? { ratings: ratingProtected.get(item.ratingKey) } : {}),
      ...(reason === 'plex_collection_protected' ? {
        collectionBlockers: [...(collectionCauses.get(item.ratingKey) ?? [])]
          .filter((id) => id !== item.ratingKey).sort().map((id) => {
            const detail = collectionDetails.get(id);
            const candidate = collectionCandidates.get(id);
            const watched = latest.get(id);
            return {
              ratingKey: id, title: detail?.title ?? candidate?.title ?? `Media ${id}`, year: detail?.year ?? candidate?.year ?? null,
              reason: detail?.kept ? 'global_keep'
                : ratingProtected.has(id) ? 'rating_protected'
                : archiveExclusions.has(id) ? 'sonarr_archive_workflow'
                  : watched != null && watched > cutoff ? 'watched_too_recently'
                    : !watchReady ? 'watch_cache_untrusted'
                      : candidate && !inventoryIds.has(id) ? 'missing_from_media_server'
                        : candidate?.dueAt != null && candidate.dueAt > generatedAt ? 'collection_member_observing'
                          : 'collection_member_ineligible',
              ...(ratingProtected.has(id) ? { ratings: ratingProtected.get(id) } : {}),
            };
          }),
      } : {}),
    });
  }

  // Include remote members that have no current release candidate so the preview
  // explains foreign/manual rows and planned removals. Stale local ownership with
  // no remote member needs no decision or remote write; a successful real run
  // retires it silently below instead of cluttering the Control Center.
  const memberDetails = maintainerrMemberDetails(targets.flatMap((target) =>
    [...target.current].filter((id) => !candidateById.has(id))));
  for (const target of targets) {
    for (const ratingKey of new Set([...target.current, ...target.managed])) {
      if (candidateById.has(ratingKey)) continue;
      const managed = target.managed.has(ratingKey);
      const current = target.current.has(ratingKey);
      if (managed && !current) continue;
      const label = memberDetails.get(ratingKey);
      const kept = !!label?.kept;
      items.push({
        ratingKey,
        title: label?.title ?? `Media ${ratingKey}`,
        year: label?.year ?? null,
        libraryKind: target.collection.type,
        collectionId: target.collection.id,
        collectionTitle: target.collection.title,
        source: managed ? 'managed' : 'manual',
        status: paused
          ? 'paused'
          : current && (managed || archiveExclusions.has(ratingKey))
            ? 'remove'
            : 'manual',
        reason: paused
          ? pauseReason ?? 'inventory_unavailable'
          : current && (managed || archiveExclusions.has(ratingKey))
            ? archiveExclusions.has(ratingKey)
              ? 'sonarr_archive_workflow'
              : kept
                ? 'global_keep'
                : (latest.get(ratingKey) ?? 0) > cutoff
                  ? 'watched_too_recently'
                : 'release_revoked'
            : 'existing_foreign_member',
        lastWatched: latest.get(ratingKey) ?? null,
        dueAt: null,
      });
    }
  }

  const summary = Object.fromEntries(
    previewStatuses.map((status) => [
      status,
      items.filter((item) => item.status === status).length,
    ])
  ) as Record<MaintainerrPreviewStatus, number>;
  const hash = planHash(targets, config.url);
  const massBlocked = config.requireMassApproval !== false && !paused && !siloEnabled && isMassChange(targets);
  const massApproved = massBlocked && getMaintainerrApprovedPlanHash() === hash;
  const preview: MaintainerrPreview = {
    pendingWrites: pending.length,
    pendingWriteItems: pending.map((entry) => ({
      ...entry, collectionTitle: collections.get(entry.collectionId)?.title ?? null,
    })),
    diagnostics,
    generatedAt,
    paused,
    pauseReason: pauseReason ?? (siloEnabled ? 'silo_preview_only' : null),
    previewOnly: siloEnabled,
    watchReady,
    watchAgeDays: config.watchAgeDays,
    observationDays: config.observationDays,
    automaticRules: config.automaticRules,
    requesterReleases: candidates.requesterReleases,
    campaignReleases: candidates.campaignReleases,
    planHash: hash,
    totalChanges: targets.reduce(
      (sum, target) => sum + target.add.size + target.remove.size,
      0
    ),
    massBlocked,
    massApproved,
    history: recentMaintainerrHistory(100),
    collections: targets.map((target) => ({
      id: target.collection.id,
      title: target.collection.title,
      type: target.collection.type,
      selected: selectedById.has(target.collection.id),
      current: target.current.size,
      managed: target.managed.size,
      desired: target.desired.size,
      add: target.add.size,
      remove: paused
        ? 0
        : target.remove.size,
    })),
    items: items.sort((a, b) =>
      previewStatuses.indexOf(a.status) - previewStatuses.indexOf(b.status) ||
      a.title.localeCompare(b.title)
    ),
    summary,
  };
  diagnostics.totalMs = Math.round(performance.now() - started);
  return { preview, targets, automaticMatches: liveAutomaticMatches };
}

/** Read-only dry run used by the Maintainerr Control Center. */
const previewCaches = new WeakMap<object, PreviewCache<MaintainerrPreview>>();

function previewCache() {
  const db = getDb();
  let cache = previewCaches.get(db);
  if (!cache) {
    cache = new PreviewCache<MaintainerrPreview>();
    previewCaches.set(db, cache);
  }
  // Includes credentials, source, rules and ownership without exposing them.
  const key = createHash('sha256').update(JSON.stringify(
    Object.entries(getAllSettings()).sort(([a], [b]) => a.localeCompare(b))
  )).digest('hex');
  return { cache, key };
}

export function savedMaintainerrPreview(): MaintainerrPreview | null {
  const { cache, key } = previewCache();
  const preview = cache.get(key);
  if (!preview) return null;
  return { ...preview, snapshot: true, massApproved: false };
}

export async function previewMaintainerr(): Promise<MaintainerrPreview> {
  const { cache, key } = previewCache();
  return cache.refresh(key, async () => (await buildMaintainerrPlan()).preview,
    (preview) => !preview.paused && preview.watchReady);
}

/** Approval changes only local authorization, not the observed remote state.
 * Recompute the operation hash and thresholds from that same validated plan.
 * Execution always builds a new live plan, never trusts this response. */
function approvedPreview({ preview, targets }: MaintainerrPlan): MaintainerrPreview {
  preview.planHash = planHash(targets, getMaintainerrConfig().url);
  preview.totalChanges = targets.reduce((sum, target) => sum + target.add.size + target.remove.size, 0);
  preview.massBlocked = !preview.paused && isMassChange(targets);
  preview.massApproved = preview.massBlocked && getMaintainerrApprovedPlanHash() === preview.planHash;
  for (const collection of preview.collections) {
    const target = targets.find((row) => row.collection.id === collection.id)!;
    collection.add = target.add.size;
  }
  preview.summary = Object.fromEntries(
    previewStatuses.map((status) => [status, 0])
  ) as Record<MaintainerrPreviewStatus, number>;
  for (const item of preview.items) preview.summary[item.status]++;
  preview.items.sort((a, b) => previewStatuses.indexOf(a.status) - previewStatuses.indexOf(b.status) ||
    a.title.localeCompare(b.title));
  preview.history = recentMaintainerrHistory(100);
  return preview;
}

/** Approve only the currently recomputed mass-change plan. */
export async function approveCurrentMaintainerrPlan(expectedPlanHash: string): Promise<MaintainerrPreview> {
  previewCaches.delete(getDb());
  const plan = await buildMaintainerrPlan();
  const { preview } = plan;
  if (preview.planHash !== expectedPlanHash) throw new Error('Maintainerr mass approval is stale.');
  if (!preview.massBlocked || getSiloProtection().enabled) throw new Error('Maintainerr plan is not mass-blocked.');
  approveMaintainerrPlan(preview.planHash);
  recordMaintainerrHistory({
    eventType: 'mass_approved', action: 'approve', reason: 'mass_change',
    planHash: preview.planHash,
  });
  return approvedPreview(plan);
}

/** Approve one currently blocked re-add after recomputing and validating it. */
export async function approveCurrentMaintainerrReadd(
  collectionId: number,
  ratingKey: string
): Promise<MaintainerrPreview> {
  return approveCurrentMaintainerrReadds([{ collectionId, ratingKey }]);
}

/** Validate the entire selection before persisting any one-time approvals. */
export async function approveCurrentMaintainerrReadds(
  members: { collectionId: number; ratingKey: string }[]
): Promise<MaintainerrPreview> {
  if (members.length === 0 || members.length > 10000 || members.some((member) =>
    !Number.isSafeInteger(member.collectionId) || member.collectionId <= 0 ||
    typeof member.ratingKey !== 'string' || !member.ratingKey.length || member.ratingKey.length > 256
  )) throw new Error('Maintainerr re-add is not currently blocked.');
  previewCaches.delete(getDb());
  const plan = await buildMaintainerrPlan();
  const { preview } = plan;
  if (preview.previewOnly || getSiloProtection().enabled) throw new Error('Maintainerr re-add is not currently blocked.');
  const unique = new Map(members.map((member) => [JSON.stringify([member.collectionId, member.ratingKey]), member]));
  const items = [...unique.values()].map(({ collectionId, ratingKey }) => {
    const item = preview.items.find((row) => row.collectionId === collectionId &&
      row.ratingKey === ratingKey && row.status === 'readd_blocked');
    if (!item) throw new Error('Maintainerr re-add is not currently blocked.');
    return item;
  });
  getDb().transaction(() => {
    for (const item of items) {
      const { ratingKey } = item;
      const collectionId = item.collectionId!;
      approveMaintainerrReadd(collectionId, ratingKey);
      recordMaintainerrHistory({
        eventType: 'readd_approved', ratingKey, title: item.title, year: item.year,
        libraryKind: item.libraryKind, collectionId,
        collectionTitle: item.collectionTitle, action: 'approve',
        reason: 'unexpected_remote_removal', planHash: preview.planHash,
      });
      const target = plan.targets.find((row) => row.collection.id === collectionId)!;
      target.add.add(ratingKey);
      target.approvedReadds.add(ratingKey);
      item.status = 'add';
      item.reason = 'readd_approved';
    }
  })();
  return approvedPreview(plan);
}

/**
 * Reconcile Keeparr's live release set into two non-destructive Maintainerr
 * collections. This function NEVER calls Maintainerr's handle/delete endpoints.
 * All targets are validated and read before the first write (fail closed).
 */
export interface MaintainerrSelection {
  planHash: string;
  operations: Array<{ collectionId: number; ratingKey: string; action: 'add' | 'remove' }>;
}

export async function syncMaintainerr(selection?: MaintainerrSelection): Promise<JobResult> {
  return withMembershipLock(async () => {
    reportJobProgress('maintainerr', 'Checking pending changes and live safety rules', 'Offene Änderungen und Live-Schutzregeln prüfen');
    try {
      const result = await executeMaintainerr(selection);
      finishJobProgress('maintainerr', true);
      return result;
    } catch (error) {
      finishJobProgress('maintainerr', false);
      throw error;
    }
  });
}

/** Reconcile only writes Keeparr actually journaled. Never claim arbitrary
 * remote members. An unconfirmed outcome remains blocked, not blindly retried. */
async function reconcilePendingMemberships(url: string): Promise<void> {
  const pending = pendingMemberships(url);
  const members = new Map<number, Set<string>>();
  for (const entry of pending) {
    if (!members.has(entry.collectionId)) {
      members.set(entry.collectionId, await collectionMembers(url, entry.collectionId));
    }
  }
  const unresolved: PendingMembershipSummary[] = [];
  for (const entry of pending) {
    const present = members.get(entry.collectionId)!.has(entry.ratingKey);
    if (present !== (entry.action === 'add')) {
      unresolved.push(entry);
      continue;
    }
    getDb().transaction(() => {
      const state = getMaintainerrManagedItems();
      const owned = new Set(state[String(entry.collectionId)] ?? []);
      if (entry.action === 'add') owned.add(entry.ratingKey); else owned.delete(entry.ratingKey);
      state[String(entry.collectionId)] = [...owned].sort();
      setMaintainerrManagedItems(state);
      trackSonarrHandoff(entry.ratingKey, entry.action);
      const item = maintainerrMemberDetails([entry.ratingKey]).get(entry.ratingKey);
      recordMaintainerrHistory({ eventType: 'membership_recovered', action: entry.action,
        ratingKey: entry.ratingKey, title: item?.title, collectionId: entry.collectionId,
        reason: 'write_confirmed_after_interruption', planHash: entry.planHash });
      clearPendingMembership(url, entry.collectionId, entry.ratingKey);
    })();
  }
  if (unresolved.length) throw new Error(
    `Maintainerr: ${unresolved.length} pending write(s) have an unconfirmed outcome. No automatic retry; inspect Maintainerr and refresh before retrying.`
  );
}

type PendingMembershipSummary = { collectionId: number; ratingKey: string };

/** Explicitly selected legacy members only. Adoption never adds/removes media;
 * the returned live preview applies Keeps/watch/inventory and normal mass stops. */
export async function adoptMaintainerrMembers(members: PendingMembershipSummary[]): Promise<MaintainerrPreview> {
  return withMembershipLock(async () => {
    previewCaches.delete(getDb());
    const url = getMaintainerrConfig().url;
    if (!url) throw new Error('Maintainerr adoption is stale.');
    await reconcilePendingMemberships(url);
    const { preview, targets } = await buildMaintainerrPlan();
    if (preview.paused || !preview.watchReady || members.length === 0) {
      throw new Error('Maintainerr adoption is stale.');
    }
    const seen = new Set<string>();
    for (const member of members) {
      const target = targets.find((row) => row.collection.id === member.collectionId);
      const key = `${member.collectionId}\0${member.ratingKey}`;
      if (!target || !preview.collections.some((row) => row.id === member.collectionId && row.selected) ||
          !target.current.has(member.ratingKey) || target.managed.has(member.ratingKey) || seen.has(key)) {
        throw new Error('Maintainerr adoption is stale.');
      }
      seen.add(key);
    }
    getDb().transaction(() => {
      const state = getMaintainerrManagedItems();
      for (const member of members) {
        state[String(member.collectionId)] = [...new Set([
          ...(state[String(member.collectionId)] ?? []), member.ratingKey,
        ])].sort();
        const item = preview.items.find((row) => row.collectionId === member.collectionId && row.ratingKey === member.ratingKey);
        recordMaintainerrHistory({ eventType: 'membership_adopted', action: 'adopt',
          ratingKey: member.ratingKey, title: item?.title, collectionId: member.collectionId,
          collectionTitle: item?.collectionTitle, reason: 'admin_adopted_existing_member' });
      }
      setMaintainerrManagedItems(state);
    })();
    return (await buildMaintainerrPlan()).preview;
  });
}

async function executeMaintainerr(selection?: MaintainerrSelection): Promise<JobResult> {
  previewCaches.delete(getDb());
  if (getSiloProtection().enabled) return { result: 0, message: 'Maintainerr hand-off paused: shared Silo files are preview-only.' };
  const config = getMaintainerrConfig();
  if (config.url) await reconcilePendingMemberships(config.url);
  const managedState = getMaintainerrManagedItems();
  if (!config.url || (!isMaintainerrConfigured() && Object.keys(managedState).length === 0)) {
    return { result: 0, message: 'Maintainerr hand-off is not configured.' };
  }
  const { preview, targets, automaticMatches } = await buildMaintainerrPlan();
  if (getSiloProtection().enabled) return { result: 0, message: 'Maintainerr hand-off paused: shared Silo files are preview-only.' };

  // An unavailable live inventory is uncertainty, not evidence that every title
  // disappeared. Freeze both membership and ownership state so a transient media-
  // server timeout cannot reset Maintainerr's grace periods through remove/re-add.
  if (preview.paused) {
    recordMaintainerrHistory({
      eventType: 'paused', action: 'none',
      reason: preview.pauseReason ?? 'unknown', planHash: preview.planHash,
    }, HISTORY_DEDUPE_SECONDS);
    return {
      result: 0,
      message:
        'Maintainerr hand-off paused: media-server inventory not ready; ' +
        'existing memberships left unchanged.',
    };
  }

  if (selection) {
    if (selection.planHash !== preview.planHash || selection.operations.length === 0) {
      throw new Error('Maintainerr selection is stale.');
    }
    const keys = new Set<string>();
    for (const operation of selection.operations) {
      const target = targets.find((row) => row.collection.id === operation.collectionId);
      const key = `${operation.collectionId}\0${operation.action}\0${operation.ratingKey}`;
      if (!target || !target[operation.action].has(operation.ratingKey) || keys.has(key)) {
        throw new Error('Maintainerr selection is stale.');
      }
      keys.add(key);
    }
    for (const target of targets) {
      target.add = new Set([...target.add].filter((id) =>
        keys.has(`${target.collection.id}\0add\0${id}`)));
      target.remove = new Set([...target.remove].filter((id) =>
        keys.has(`${target.collection.id}\0remove\0${id}`)));
      target.approvedReadds = new Set([...target.approvedReadds].filter((id) => target.add.has(id)));
      // Preserve ownership of removals that were deliberately not selected.
      for (const id of target.managed) {
        if (!target.remove.has(id)) target.desired.add(id);
      }
    }
  }

  // Preview is strictly read-only. Only a real run with trusted watch data and
  // successful live inventory checks advances or resets automatic-rule clocks.
  // Missing media is excluded so stale inventory cannot mature into a hand-off.
  if (preview.watchReady) {
    reconcileMaintainerrRuleTracking(
      automaticMatches,
      preview.generatedAt
    );
  } else {
    // Unknown watch state cannot prove uninterrupted eligibility. Reset the
    // automatic clocks so recovery starts a fresh observation period.
    reconcileMaintainerrRuleTracking([], preview.generatedAt);
  }

  // A one-time approval is valid only while its exact operation set is current.
  // Invalidate stale approvals during a safe real-job plan; uncertainty above
  // freezes approvals along with membership and ownership state.
  const approvedPlanHash = getMaintainerrApprovedPlanHash();
  if (approvedPlanHash && approvedPlanHash !== preview.planHash) {
    clearMaintainerrPlanApproval();
  }
  const activeReadds = new Set(
    targets.flatMap((target) =>
      [...target.approvedReadds].map((id) => `${target.collection.id}\0${id}`)
    )
  );
  for (const [collectionId, ids] of Object.entries(getMaintainerrApprovedReadds())) {
    for (const id of ids) {
      if (!activeReadds.has(`${collectionId}\0${id}`)) {
        consumeMaintainerrReaddApproval(Number(collectionId), id);
      }
    }
  }
  if (!selection && preview.massBlocked && !preview.massApproved) {
    recordMaintainerrHistory({
      eventType: 'mass_blocked', action: 'none', reason: 'mass_change',
      planHash: preview.planHash,
    }, HISTORY_DEDUPE_SECONDS);
    return {
      result: 0,
      message:
        `Maintainerr hand-off blocked: ${preview.totalChanges} planned changes ` +
        'require approval in the Control Center.',
    };
  }

  // Consume every one-time approval before the first remote write. A partial or
  // failed run therefore cannot silently reuse authorization on a later plan.
  if (!selection && preview.massBlocked && !consumeMaintainerrPlanApproval(preview.planHash)) {
    return { result: 0, message: 'Maintainerr hand-off blocked: plan approval expired.' };
  }
  for (const target of targets) {
    for (const id of target.approvedReadds) {
      if (!consumeMaintainerrReaddApproval(target.collection.id, id)) {
        return { result: 0, message: 'Maintainerr hand-off blocked: re-add approval expired.' };
      }
    }
  }
  for (const item of preview.items.filter((row) => row.status === 'readd_blocked')) {
    recordMaintainerrHistory({
      eventType: 'readd_blocked', ratingKey: item.ratingKey, title: item.title,
      year: item.year, libraryKind: item.libraryKind,
      collectionId: item.collectionId, collectionTitle: item.collectionTitle,
      action: 'none', reason: item.reason, planHash: preview.planHash,
    }, HISTORY_DEDUPE_SECONDS);
  }

  let added = 0;
  let removed = 0;
  const totalChanges = targets.reduce((sum, target) => sum + target.add.size + target.remove.size, 0);
  const progress = (phase: string, phaseDe: string) => reportJobProgress('maintainerr', phase, phaseDe,
    added + removed, totalChanges);
  progress('Applying membership changes', 'Mitgliedschaften abgleichen');
  const previewByMember = new Map(preview.items.map((item) =>
    [`${item.collectionId}\0${item.ratingKey}`, item]));
  // Keep vetoes first: only remove memberships previously managed by Keeparr.
  for (const target of targets) {
    const remove = [...target.remove];
    for (let offset = 0; offset < remove.length; offset += MEMBERSHIP_BATCH_SIZE) {
      if (getSiloProtection().enabled) throw new Error('Maintainerr hand-off stopped: shared Silo files are preview-only.');
      const batch = remove.slice(offset, offset + MEMBERSHIP_BATCH_SIZE);
      journalMemberships(config.url, target.collection.id, batch, 'remove', preview.planHash);
      progress('Removing memberships; waiting for acknowledgement', 'Mitgliedschaften entfernen; auf Bestätigung warten');
      try { await changeMembership(config.url, target.collection.id, batch, 'remove'); }
      catch (error) {
        // Preserve the original request error if the follow-up read also fails.
        try { await reconcilePendingMemberships(config.url); } catch { throw error; }
        if (!(error instanceof MaintainerrTimeoutError)) throw error;
        // Recovery already persisted ownership/history and cleared the journal.
        // Keep this plan's in-memory state aligned without recording it twice.
        for (const id of batch) target.managed.delete(id);
        removed += batch.length;
        progress('Timed-out removal confirmed by live read', 'Entfernung nach Timeout durch Live-Abfrage bestätigt');
        continue;
      }
      getDb().transaction(() => {
        removed += batch.length;
        for (const id of batch) target.managed.delete(id);
        setMaintainerrManagedItems(
          Object.fromEntries(targets.map((t) => [String(t.collection.id), [...t.managed].sort()]))
        );
        for (const id of batch) {
          const item = previewByMember.get(`${target.collection.id}\0${id}`);
          recordMaintainerrHistory({
            eventType: 'membership_removed', ratingKey: id, title: item?.title,
            year: item?.year, libraryKind: item?.libraryKind ?? target.collection.type,
            collectionId: target.collection.id, collectionTitle: target.collection.title,
            action: 'remove', reason: item?.reason ?? 'release_revoked',
            planHash: preview.planHash,
          });
          trackSonarrHandoff(id, 'remove');
          clearPendingMembership(config.url, target.collection.id, id);
        }
      })();
      progress('Acknowledged membership changes', 'Bestätigte Mitgliedschaftsänderungen');
    }
  }
  // Only after every removal succeeded, add new desired memberships.
  for (const target of targets) {
    const add = [...target.add];
    for (let offset = 0; offset < add.length; offset += MEMBERSHIP_BATCH_SIZE) {
      if (getSiloProtection().enabled) throw new Error('Maintainerr hand-off stopped: shared Silo files are preview-only.');
      const batch = add.slice(offset, offset + MEMBERSHIP_BATCH_SIZE);
      journalMemberships(config.url, target.collection.id, batch, 'add', preview.planHash);
      progress('Adding memberships; waiting for acknowledgement', 'Mitgliedschaften hinzufügen; auf Bestätigung warten');
      try { await changeMembership(config.url, target.collection.id, batch, 'add'); }
      catch (error) {
        try { await reconcilePendingMemberships(config.url); } catch { throw error; }
        if (!(error instanceof MaintainerrTimeoutError)) throw error;
        // Do not repeat the POST or duplicate recovery history/side effects.
        for (const id of batch) target.managed.add(id);
        added += batch.length;
        progress('Timed-out addition confirmed by live read', 'Hinzufügung nach Timeout durch Live-Abfrage bestätigt');
        continue;
      }
      getDb().transaction(() => {
        added += batch.length;
        for (const id of batch) target.managed.add(id);
        setMaintainerrManagedItems(
          Object.fromEntries(targets.map((t) => [String(t.collection.id), [...t.managed].sort()]))
        );
        for (const id of batch) {
          const item = previewByMember.get(`${target.collection.id}\0${id}`);
          recordMaintainerrHistory({
            eventType: 'membership_added', ratingKey: id, title: item?.title,
            year: item?.year, libraryKind: item?.libraryKind ?? target.collection.type,
            collectionId: target.collection.id, collectionTitle: target.collection.title,
            action: 'add', reason: item?.reason ?? 'eligible', planHash: preview.planHash,
          });
          trackSonarrHandoff(id, 'add');
          clearPendingMembership(config.url, target.collection.id, id);
        }
      })();
      progress('Acknowledged membership changes', 'Bestätigte Mitgliedschaftsänderungen');
    }
  }

  const nextState: Record<string, string[]> = {};
  progress('Saving final ownership state', 'Abschließenden Besitzstand speichern');
  const selectedIds = new Set(
    preview.collections.filter((collection) => collection.selected).map((collection) => collection.id)
  );
  for (const target of targets) {
    const owned = [...target.managed].filter((id) => target.desired.has(id)).sort();
    if (owned.length > 0 || selectedIds.has(target.collection.id)) {
      nextState[String(target.collection.id)] = owned;
    }
  }
  setMaintainerrManagedItems(nextState);
  const matched = targets.reduce((sum, target) => sum + target.desired.size, 0);
  const missing = preview.items.filter(
    (item) => item.reason === 'missing_from_media_server'
  ).length;
  const recentlyWatched = preview.items.filter(
    (item) => item.reason === 'watched_too_recently'
  ).length;
  return {
    result: added + removed,
    message:
      `Maintainerr hand-off: ${added} added, ${removed} removed, ${matched} desired; ` +
      `${preview.requesterReleases} requester release(s), ` +
      `${preview.campaignReleases} closed-campaign release(s), ` +
      `${preview.summary.tracking} automatic title(s) under observation, ` +
      `${missing} no longer on media server, ` +
      (preview.watchReady
        ? `${recentlyWatched} watched within ${config.watchAgeDays} day(s)`
        : 'watch data not ready — all Keeparr memberships withdrawn') +
      `${preview.summary.outside ? `, ${preview.summary.outside} outside selected libraries` : ''}.`,
  };
}
