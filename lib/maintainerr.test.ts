import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { __closeDb, __setTestDbToMemory } from './db';
import { getJobProgress } from './job-progress';
import { refreshMovieRatings } from './rating-cache';
import { mergeRatingProtection } from './rating-protection';
import { setRadarrInstances } from './settings';
import {
  addKeep,
  addDelete,
  removeDelete,
  closeCleanupCampaign,
  createCleanupCampaign,
  reviewCleanupCampaignItem,
  setJobState,
  recentMaintainerrHistory,
  maintainerrRuleTracking,
  replaceSeerrRequests,
  replaceArrItems,
  createArchiveRun,
  tombstoneStale,
  upsertWatchBatch,
  upsertMediaBatch,
} from './queries';
import {
  getWatchSourceFingerprint,
  getMaintainerrApprovedPlanHash,
  getMaintainerrConfig,
  getMaintainerrManagedItems,
  setMaintainerrConfig,
  setMaintainerrManagedItems,
  writeSetting,
} from './settings';
import {
  approveCurrentMaintainerrPlan,
  approveCurrentMaintainerrReadd,
  approveCurrentMaintainerrReadds,
  previewMaintainerr,
  listMaintainerrPendingWrites,
  reviewMaintainerrPendingWrite,
  savedMaintainerrPreview,
  syncMaintainerr,
  adoptMaintainerrMembers,
  testMaintainerr,
} from './maintainerr';
import type { MediaBackend } from './mediaserver';
import { journalMemberships, pendingMemberships } from './maintainerr-journal';
import { archiveDashboard, previewArchive, executeArchive } from './archive';

let fakeBackend: MediaBackend;
vi.mock('./mediaserver', () => ({ getBackend: () => fakeBackend }));
const { playbackMock } = vi.hoisted(() => ({ playbackMock: vi.fn() }));
vi.mock('./tautulli', () => ({ activePlaybackTitles: playbackMock }));

const GB = 1024 ** 3;
const BASE = 1_800_000_000;

async function approveDisplayedPlan() {
  const { planHash } = await previewMaintainerr();
  return approveCurrentMaintainerrPlan(planHash);
}

type Kind = 'movie' | 'show';
interface RemoteCollection {
  id: number;
  title: string;
  type: Kind;
  libraryId: string;
  arrAction: number;
  isActive: boolean;
  deleteAfterDays: number;
  keepInMaintainerrOnly: boolean;
  tagInArr: boolean;
}

const collections: RemoteCollection[] = [
  {
    id: 10, title: 'Keeparr movies', type: 'movie', libraryId: 'movies',
    arrAction: 4, isActive: true, deleteAfterDays: 14,
    keepInMaintainerrOnly: true, tagInArr: false,
  },
  {
    id: 20, title: 'Keeparr shows', type: 'show', libraryId: 'shows',
    arrAction: 4, isActive: true, deleteAfterDays: 14,
    keepInMaintainerrOnly: true, tagInArr: false,
  },
];

const json = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });

function releasedMedia(): void {
  upsertMediaBatch([
    {
      ratingKey: 'movie-1', sectionId: 'movies', libraryKind: 'movie',
      title: 'Movie', year: 2020, thumb: null, sizeBytes: 20 * GB, addedAt: 1,
      guidTmdb: '1', guidTvdb: null,
    },
    {
      ratingKey: 'show-1', sectionId: 'shows', libraryKind: 'show',
      title: 'Show', year: 2021, thumb: null, sizeBytes: 30 * GB, addedAt: 1,
      guidTmdb: null, guidTvdb: '2',
    },
  ]);
  const campaign = createCleanupCampaign({
    name: 'Release', targetBytes: GB, deadlineAt: BASE + 60,
    gracePeriodDays: 0, minScore: 0, createdBy: 'admin',
    watchAvailable: false, arrAvailable: false,
  });
  reviewCleanupCampaignItem(campaign.id, 'movie-1', 'member');
  reviewCleanupCampaignItem(campaign.id, 'show-1', 'member');
  vi.setSystemTime((BASE + 61) * 1000);
  expect(closeCleanupCampaign(campaign.id)).toBe(true);
}

function requesterReleasedMedia(): void {
  upsertMediaBatch([
    {
      ratingKey: 'requester-movie', sectionId: 'movies', libraryKind: 'movie',
      title: 'Requester movie', year: 2022, thumb: null, sizeBytes: 10 * GB, addedAt: 1,
      guidTmdb: '3', guidTvdb: null,
    },
    {
      ratingKey: 'requester-show', sectionId: 'shows', libraryKind: 'show',
      title: 'Requester show', year: 2023, thumb: null, sizeBytes: 15 * GB, addedAt: 1,
      guidTmdb: null, guidTvdb: '4',
    },
  ]);
  addDelete('requester', 'requester-movie');
  addDelete('requester', 'requester-show');
}

function bulkRequesterReleases(count: number): string[] {
  const ids = Array.from({ length: count }, (_, index) => `bulk-${index + 1}`);
  upsertMediaBatch(ids.map((ratingKey, index) => ({
    ratingKey,
    sectionId: 'movies',
    libraryKind: 'movie' as const,
    title: `Bulk ${index + 1}`,
    year: 2020,
    thumb: null,
    sizeBytes: GB,
    addedAt: 1,
    guidTmdb: String(1000 + index),
    guidTvdb: null,
  })));
  for (const id of ids) addDelete('requester', id);
  return ids;
}

function mockMaintainerr(opts: {
  rows?: RemoteCollection[];
  movieMembers?: string[];
  showMembers?: string[];
  invalidMembers?: boolean;
} = {}) {
  const members = new Map<number, Set<string>>([
    [10, new Set(opts.movieMembers ?? [])],
    [20, new Set(opts.showMembers ?? [])],
  ]);
  const writes: Array<{ path: string; body: Record<string, unknown> }> = [];
  const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.pathname === '/api/collections/overlay-data') {
      return json(opts.rows ?? collections);
    }
    const rule = url.pathname.match(/^\/api\/rules\/collection\/(\d+)$/);
    if (rule) return json({ useRules: false });
    if (url.pathname === '/api/collections/media/') {
      if (opts.invalidMembers) return json({ unexpected: true });
      const id = Number(url.searchParams.get('collectionId'));
      return json([...(members.get(id) ?? [])].map((mediaServerId) => ({ mediaServerId })));
    }
    if (url.pathname === '/api/collections/add' || url.pathname === '/api/collections/remove') {
      const body = JSON.parse(String(init?.body)) as {
        collectionId: number;
        media: { mediaServerId: string }[];
        manual?: boolean;
      };
      writes.push({ path: url.pathname, body });
      const target = members.get(body.collectionId)!;
      for (const row of body.media) {
        if (url.pathname.endsWith('/add')) target.add(row.mediaServerId);
        else target.delete(row.mediaServerId);
      }
      return new Response(null, { status: 201 });
    }
    return json({ error: 'unexpected route' }, 404);
  });
  vi.stubGlobal('fetch', fetchMock);
  return { members, writes, fetchMock };
}

beforeEach(() => {
  playbackMock.mockReset().mockResolvedValue(new Set());
  __setTestDbToMemory();
  vi.useFakeTimers();
  vi.setSystemTime(BASE * 1000);
  fakeBackend = {
    listSections: async () => [
      { id: 'movies', title: 'Movies', kind: 'movie', paths: [] },
      { id: 'shows', title: 'Shows', kind: 'show', paths: [] },
    ],
    listSectionItems: async (sectionId) => sectionId === 'movies'
      ? [
          { ratingKey: 'movie-1', title: 'Movie', year: 2020, thumb: null,
            addedAt: 1, guidTmdb: '1', guidTvdb: null, guidImdb: null, sizeBytes: 20 * GB },
          { ratingKey: 'requester-movie', title: 'Requester movie', year: 2022, thumb: null,
            addedAt: 1, guidTmdb: '3', guidTvdb: null, guidImdb: null, sizeBytes: 10 * GB },
        ]
      : [
          { ratingKey: 'show-1', title: 'Show', year: 2021, thumb: null,
            addedAt: 1, guidTmdb: null, guidTvdb: '2', guidImdb: null, sizeBytes: 30 * GB },
          { ratingKey: 'requester-show', title: 'Requester show', year: 2023, thumb: null,
            addedAt: 1, guidTmdb: null, guidTvdb: '4', guidImdb: null, sizeBytes: 15 * GB },
        ],
    itemExists: async () => true,
    recentItems: async () => [],
    showSize: async () => 0,
    getWatchData: async () => null,
  };
  setMaintainerrConfig({
    url: 'http://maintainerr:6246',
    movieCollectionId: 10,
    showCollectionId: 20,
    watchAgeDays: 180,
    enabled: true,
  });
  writeSetting('tautulli_url', 'http://tautulli:8181');
  writeSetting('tautulli_api_key', 'watch-key');
  setJobState('watch', { lastStatus: 'ok', lastRun: BASE });
  writeSetting('watch_source_fingerprint', getWatchSourceFingerprint()!);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});
afterAll(() => __closeDb());

describe('Maintainerr safe hand-off', () => {
  it.each(['recent', 'offline'] as const)('shows shared Silo protection in the dry run without writing: %s', async (outcome) => {
    requesterReleasedMedia();
    writeSetting('silo_protection_enabled', '1');
    writeSetting('silo_url', 'http://silo');
    writeSetting('silo_api_key', 'key');
    const remote = mockMaintainerr();
    const fetch = remote.fetchMock.getMockImplementation()!;
    const page = (items: unknown[]) => json({ items, page: { has_more: false } });
    remote.fetchMock.mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      if (url.hostname !== 'silo') return fetch(input, init);
      if (outcome === 'offline') return json({}, 503);
      if (url.pathname.endsWith('/capabilities')) return json({ state: 'available', allowed: true, available: true });
      if (url.pathname.endsWith('/sessions')) return page([]);
      if (url.pathname.endsWith('/playback-history')) return page([{ media_type: 'movie', media_item_id: 'silo-movie', ended_at: new Date(BASE * 1000).toISOString() }]);
      return page([{ content_id: 'silo-movie', type: 'movie', tmdb_id: '3' }]);
    });
    const preview = await previewMaintainerr();
    expect(preview.previewOnly).toBe(true);
    expect(preview.items.find((item) => item.ratingKey === 'requester-movie')).toMatchObject(outcome === 'recent'
      ? { status: 'blocked_recent', reason: 'silo_recent_playback' }
      : { status: 'paused', reason: 'silo_unverifiable' });
    expect(await syncMaintainerr()).toMatchObject({ result: 0 });
    expect(remote.writes).toEqual([]);
  });

  it('reads the current journal locally even when Maintainerr is unreachable', async () => {
    releasedMedia();
    const fetchMock = vi.fn().mockRejectedValue(new Error('Maintainerr offline'));
    vi.stubGlobal('fetch', fetchMock);
    await expect(previewMaintainerr()).rejects.toThrow('Maintainerr offline');
    fetchMock.mockClear();
    expect(listMaintainerrPendingWrites()).toEqual([]);
    journalMemberships('http://maintainerr:6246', 10, ['movie-1'], 'add', 'old-plan');
    journalMemberships('http://other:6246', 10, ['foreign'], 'add', 'old-plan');
    expect(listMaintainerrPendingWrites()).toEqual([
      { ratingKey: 'movie-1', title: 'Movie', year: 2020, collectionId: 10, collectionTitle: null, action: 'add', intentId: expect.stringMatching(/^[a-f0-9]{64}$/) },
    ]);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(pendingMemberships('http://maintainerr:6246')).toHaveLength(1);
  });

  it('checks and closes exactly one unapplied intent without remote writes or ownership changes', async () => {
    const url = 'http://maintainerr:6246';
    setMaintainerrManagedItems({ '10': ['kept-ownership'] });
    journalMemberships(url, 10, ['220861', '220862'], 'add', 'old-plan');
    const fetchMock = vi.fn(async (input: string, init?: RequestInit) => {
      expect(init?.method ?? 'GET').toBe('GET');
      if (new URL(input).pathname === '/api/collections/collection/10') return json({ ...collections[0], mediaServerId: null, manualCollection: false });
      return json([]);
    });
    vi.stubGlobal('fetch', fetchMock);
    const intent = listMaintainerrPendingWrites().find((item) => item.ratingKey === '220861')!;
    expect(await reviewMaintainerrPendingWrite(intent.intentId, false)).toEqual({ status: 'not_applied' });
    expect(pendingMemberships(url)).toHaveLength(2);
    expect(recentMaintainerrHistory()).toEqual([]);
    expect(await reviewMaintainerrPendingWrite(intent.intentId, true)).toEqual({ status: 'closed' });
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(pendingMemberships(url).map((entry) => entry.ratingKey)).toEqual(['220862']);
    expect(getMaintainerrManagedItems()).toEqual({ '10': ['kept-ownership'] });
    expect(recentMaintainerrHistory()).toMatchObject([{ eventType: 'pending_closed', ratingKey: '220861' }]);
    journalMemberships(url, 10, ['220861'], 'add', 'old-plan');
    await expect(reviewMaintainerrPendingWrite(intent.intentId, true)).rejects.toThrow('stale');
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(pendingMemberships(url)).toHaveLength(2);
  });

  it.each([
    [false, false, 'closed'],
    [true, true, 'applied'],
    [false, true, 'inconsistent'],
    [true, false, 'inconsistent'],
    [false, null, 'unverifiable'],
  ] as const)('rechecks linked collection on close: Maintainerr %s, Plex %s → %s', async (maintainerrPresent, plexPresent, expected) => {
    const url = 'http://maintainerr:6246';
    writeSetting('plex_base_url', 'http://plex:32400');
    writeSetting('plex_server_token', 'test-plex-token');
    journalMemberships(url, 10, ['220861'], 'add', 'old-plan');
    const fetchMock = vi.fn(async (input: string, init?: RequestInit) => {
      expect(init?.method ?? 'GET').toBe('GET');
      const path = new URL(input).pathname;
      if (path === '/api/collections/collection/10') return json({
        ...collections[0], libraryId: '7', keepInMaintainerrOnly: false, mediaServerId: '275807', mediaServerType: 'plex',
      });
      if (path === '/api/collections/media/') return json(maintainerrPresent ? [{ mediaServerId: '220861' }] : []);
      if (path === '/library/metadata/275807') return json({ MediaContainer: {
        librarySectionID: 7, Metadata: [{ ratingKey: '275807', type: 'collection' }],
      } });
      if (path === '/library/collections/275807/children') return json({ MediaContainer: {
        size: plexPresent ? 1 : 0, totalSize: plexPresent === false ? 0 : 1,
        ...(plexPresent && { Metadata: [{ ratingKey: '220861' }] }),
      } });
      throw new Error(`Unexpected request: ${path}`);
    });
    vi.stubGlobal('fetch', fetchMock);
    expect(await reviewMaintainerrPendingWrite(listMaintainerrPendingWrites()[0].intentId, true)).toEqual({ status: expected });
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(pendingMemberships(url)).toHaveLength(expected === 'closed' ? 0 : 1);
    expect(getMaintainerrManagedItems()).toEqual({});
  });

  it('leaves a pending removal and its ownership unchanged when Maintainerr is offline', async () => {
    const url = 'http://maintainerr:6246';
    setMaintainerrManagedItems({ '10': ['220861'] });
    journalMemberships(url, 10, ['220861'], 'remove', 'old-plan');
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('Maintainerr offline')));
    expect(await reviewMaintainerrPendingWrite(listMaintainerrPendingWrites()[0].intentId, true)).toEqual({ status: 'unverifiable' });
    expect(pendingMemberships(url)).toHaveLength(1);
    expect(getMaintainerrManagedItems()).toEqual({ '10': ['220861'] });
    expect(recentMaintainerrHistory()).toEqual([]);
  });

  it('keeps pending ids visible when the hand-off is not configured', async () => {
    setMaintainerrConfig({ ...getMaintainerrConfig(), movieCollectionIds: [], showCollectionIds: [], enabled: false });
    journalMemberships('http://maintainerr:6246', 99, ['missing-id'], 'add', 'old-plan');
    const remote = mockMaintainerr();
    const preview = await previewMaintainerr();
    expect(preview.pauseReason).toBe('not_configured');
    expect(preview.pendingWrites).toBe(1);
    expect(preview.pendingWriteItems).toEqual([
      { ratingKey: 'missing-id', title: null, year: null, collectionId: 99, collectionTitle: null, action: 'add' },
    ]);
    expect(remote.fetchMock).not.toHaveBeenCalled();
    expect(pendingMemberships('http://maintainerr:6246')).toHaveLength(1);
  });

  it('shows pending titles, actions and collections without resolving or retrying writes', async () => {
    releasedMedia();
    const remote = mockMaintainerr({ movieMembers: ['movie-1'] });
    journalMemberships('http://maintainerr:6246', 10, ['movie-1'], 'add', 'old-plan');
    journalMemberships('http://maintainerr:6246', 20, ['show-1'], 'remove', 'old-plan');
    journalMemberships('http://maintainerr:6246', 10, ['unknown-id'], 'add', 'old-plan');

    const preview = await previewMaintainerr();
    expect(preview.pendingWrites).toBe(3);
    expect(preview.pendingWriteItems).toEqual(expect.arrayContaining([
      { ratingKey: 'movie-1', title: 'Movie', year: 2020, collectionId: 10, collectionTitle: 'Keeparr movies', action: 'add' },
      { ratingKey: 'show-1', title: 'Show', year: 2021, collectionId: 20, collectionTitle: 'Keeparr shows', action: 'remove' },
      { ratingKey: 'unknown-id', title: null, year: null, collectionId: 10, collectionTitle: 'Keeparr movies', action: 'add' },
    ]));
    expect(pendingMemberships('http://maintainerr:6246')).toHaveLength(3);
    expect(remote.writes).toEqual([]);
    expect(getMaintainerrManagedItems()).toEqual({});
    expect(recentMaintainerrHistory()).toEqual([]);
  });

  it('sends bounded sequential batches and commits each confirmed batch', async () => {
    bulkRequesterReleases(12);
    const remote = mockMaintainerr();
    await approveDisplayedPlan();
    expect((await syncMaintainerr()).result).toBe(12);
    expect(remote.writes.map((write) => (write.body.media as unknown[]).length)).toEqual([5, 5, 2]);
    expect(getMaintainerrManagedItems()['10']).toHaveLength(12);
    expect(pendingMemberships('http://maintainerr:6246')).toEqual([]);
    expect(getJobProgress('maintainerr')).toMatchObject({ status: 'complete', completed: 12, total: 12 });
  });

  it('recovers an applied timed-out batch without claiming foreign members or retrying POST', async () => {
    bulkRequesterReleases(8);
    const remote = mockMaintainerr({ movieMembers: ['foreign'] });
    const fetch = remote.fetchMock.getMockImplementation()!;
    remote.fetchMock.mockImplementation(async (input, init) => {
      const response = await fetch(input, init);
      if (String(input).endsWith('/add')) throw new DOMException('late response', 'TimeoutError');
      return response;
    });
    expect((await syncMaintainerr()).result).toBe(8);
    expect(remote.writes).toHaveLength(2);
    expect(getMaintainerrManagedItems()['10']).toHaveLength(8);
    expect(getMaintainerrManagedItems()['10']).not.toContain('foreign');
    expect(pendingMemberships('http://maintainerr:6246')).toEqual([]);
    expect(getJobProgress('maintainerr')).toMatchObject({ status: 'complete', completed: 8, total: 8 });
    remote.fetchMock.mockImplementation(fetch);
    expect((await syncMaintainerr()).result).toBe(0);
    expect(remote.writes.map((write) => (write.body.media as unknown[]).length)).toEqual([5, 3]);
    expect(getMaintainerrManagedItems()['10']).toHaveLength(8);
    expect(getJobProgress('maintainerr')).toMatchObject({ status: 'complete', completed: 0, total: 0 });
    expect(recentMaintainerrHistory().filter((row) => row.eventType === 'membership_recovered')).toHaveLength(8);
    expect(recentMaintainerrHistory().filter((row) => row.eventType === 'membership_added')).toHaveLength(0);
  });

  it('keeps successful progress and durable uncertain intents across a failed read and later run', async () => {
    const ids = bulkRequesterReleases(8);
    const remote = mockMaintainerr();
    const fetch = remote.fetchMock.getMockImplementation()!;
    let adds = 0;
    let failed = false;
    remote.fetchMock.mockImplementation(async (input, init) => {
      if (String(input).endsWith('/add') && ++adds === 2) {
        failed = true;
        throw new DOMException('timeout', 'TimeoutError');
      }
      if (failed && String(input).includes('/media/')) throw new Error('offline');
      return fetch(input, init);
    });
    await expect(syncMaintainerr()).rejects.toThrow('timed out');
    expect(getMaintainerrManagedItems()['10']).toHaveLength(5);
    expect(pendingMemberships('http://maintainerr:6246')).toHaveLength(3);
    expect(getJobProgress('maintainerr')).toMatchObject({ status: 'error', completed: 5, total: 8 });
    remote.fetchMock.mockImplementation(fetch);
    await expect(syncMaintainerr()).rejects.toThrow('unconfirmed outcome');
    expect(remote.writes).toHaveLength(1);
    // A late server completion becomes visible after process-local state is gone.
    for (const id of ids.slice(5)) remote.members.get(10)!.add(id);
    await syncMaintainerr();
    expect(getMaintainerrManagedItems()['10']).toHaveLength(8);
    expect(remote.writes).toHaveLength(1);
    expect(pendingMemberships('http://maintainerr:6246')).toEqual([]);
  });

  it('continues recovered removals before additions without losing ownership across targets', async () => {
    const ids = bulkRequesterReleases(8);
    setMaintainerrManagedItems({ '10': ['old-movie'], '20': ['old-show'] });
    const remote = mockMaintainerr({ movieMembers: ['old-movie', 'foreign'], showMembers: ['old-show'] });
    const fetch = remote.fetchMock.getMockImplementation()!;
    let additions = 0;
    remote.fetchMock.mockImplementation(async (input, init) => {
      const response = await fetch(input, init);
      const url = String(input);
      if (url.endsWith('/remove') || (url.endsWith('/add') && ++additions === 1)) {
        throw new DOMException('late response', 'TimeoutError');
      }
      return response;
    });
    expect((await syncMaintainerr()).result).toBe(10);
    expect(remote.writes.map((write) => write.path)).toEqual([
      '/api/collections/remove', '/api/collections/remove', '/api/collections/add', '/api/collections/add',
    ]);
    expect([...remote.members.get(10)!].sort()).toEqual([...ids, 'foreign'].sort());
    expect([...remote.members.get(20)!]).toEqual([]);
    expect(getMaintainerrManagedItems()['10']?.sort()).toEqual(ids.sort());
    expect(getMaintainerrManagedItems()['20'] ?? []).toEqual([]);
    expect(pendingMemberships('http://maintainerr:6246')).toEqual([]);
    expect(getJobProgress('maintainerr')).toMatchObject({ status: 'complete', completed: 10, total: 10 });
    const history = recentMaintainerrHistory();
    expect(history.filter((row) => row.eventType === 'membership_recovered')).toHaveLength(7);
    expect(history.filter((row) => row.eventType === 'membership_added')).toHaveLength(3);
    expect(history.filter((row) => row.eventType === 'membership_removed')).toHaveLength(0);
  });

  it('stops on partially applied timed-out additions and does not send the next batch', async () => {
    const ids = bulkRequesterReleases(8);
    const remote = mockMaintainerr();
    const fetch = remote.fetchMock.getMockImplementation()!;
    let posts = 0;
    remote.fetchMock.mockImplementation(async (input, init) => {
      if (String(input).endsWith('/add')) {
        posts++;
        remote.members.get(10)!.add(ids[0]);
        throw new DOMException('partial response', 'TimeoutError');
      }
      return fetch(input, init);
    });
    await expect(syncMaintainerr()).rejects.toThrow('timed out');
    expect(posts).toBe(1);
    expect(getMaintainerrManagedItems()['10']).toEqual([ids[0]]);
    expect(pendingMemberships('http://maintainerr:6246')).toHaveLength(4);
    await expect(syncMaintainerr()).rejects.toThrow('unconfirmed outcome');
    expect(posts).toBe(1);
  });

  it('does not continue after an HTTP failure even when a follow-up read confirms the write', async () => {
    bulkRequesterReleases(8);
    const remote = mockMaintainerr();
    const fetch = remote.fetchMock.getMockImplementation()!;
    remote.fetchMock.mockImplementation(async (input, init) => {
      const response = await fetch(input, init);
      return String(input).endsWith('/add') ? json({ error: 'server error' }, 500) : response;
    });
    await expect(syncMaintainerr()).rejects.toThrow('HTTP 500');
    expect(remote.writes).toHaveLength(1);
    expect(getMaintainerrManagedItems()['10']).toHaveLength(5);
    expect(pendingMemberships('http://maintainerr:6246')).toEqual([]);
  });

  it('does not add any titles after a partially applied timed-out removal', async () => {
    bulkRequesterReleases(8);
    setMaintainerrManagedItems({ '10': ['old-a', 'old-b'] });
    const remote = mockMaintainerr({ movieMembers: ['old-a', 'old-b'] });
    await approveDisplayedPlan();
    const fetch = remote.fetchMock.getMockImplementation()!;
    let removals = 0;
    remote.fetchMock.mockImplementation(async (input, init) => {
      if (String(input).endsWith('/remove')) {
        removals++;
        remote.members.get(10)!.delete('old-a');
        throw new DOMException('partial response', 'TimeoutError');
      }
      return fetch(input, init);
    });
    await expect(syncMaintainerr()).rejects.toThrow('timed out');
    expect(removals).toBe(1);
    expect(remote.writes).toEqual([]);
    expect(getMaintainerrManagedItems()['10']).toEqual(['old-b']);
    expect(pendingMemberships('http://maintainerr:6246')).toEqual([
      expect.objectContaining({ ratingKey: 'old-b', action: 'remove' }),
    ]);
  });

  it('previews do not recover intents and recovery cannot bypass a new Keep', async () => {
    requesterReleasedMedia();
    const remote = mockMaintainerr({ movieMembers: ['requester-movie', 'foreign'] });
    journalMemberships('http://maintainerr:6246', 10, ['requester-movie'], 'add', 'old-plan');
    addKeep('protector', 'requester-movie');
    await previewMaintainerr();
    expect(getMaintainerrManagedItems()).toEqual({});
    expect(pendingMemberships('http://maintainerr:6246')).toHaveLength(1);
    await syncMaintainerr();
    expect(remote.members.get(10)).toEqual(new Set(['foreign']));
    expect(getMaintainerrManagedItems()['10']).not.toContain('foreign');
  });

  it('adopts only explicit live members without remote writes, then withdraws a kept title', async () => {
    requesterReleasedMedia();
    const remote = mockMaintainerr({ movieMembers: ['requester-movie', 'foreign'] });
    addKeep('protector', 'requester-movie');
    const preview = await adoptMaintainerrMembers([{ collectionId: 10, ratingKey: 'requester-movie' }]);
    expect(preview.items).toContainEqual(expect.objectContaining({
      ratingKey: 'requester-movie', status: 'remove', reason: 'global_keep',
    }));
    expect(remote.writes).toEqual([]);
    expect(getMaintainerrManagedItems()['10']).toEqual(['requester-movie']);
    await syncMaintainerr();
    expect(remote.members.get(10)).toEqual(new Set(['foreign']));
    expect(recentMaintainerrHistory()).toContainEqual(expect.objectContaining({ eventType: 'membership_adopted' }));
  });

  it('validates the entire adoption selection before storing any ownership', async () => {
    requesterReleasedMedia();
    mockMaintainerr({ movieMembers: ['requester-movie'] });
    await expect(adoptMaintainerrMembers([
      { collectionId: 10, ratingKey: 'requester-movie' }, { collectionId: 20, ratingKey: 'absent' },
    ])).rejects.toThrow('adoption is stale');
    expect(getMaintainerrManagedItems()).toEqual({});
  });

  it('recovers a removal completed before interruption', async () => {
    requesterReleasedMedia();
    setMaintainerrManagedItems({ '10': ['requester-movie'] });
    journalMemberships('http://maintainerr:6246', 10, ['requester-movie'], 'remove', 'old-plan');
    addKeep('protector', 'requester-movie');
    const remote = mockMaintainerr();
    await syncMaintainerr();
    expect(getMaintainerrManagedItems()['10']).not.toContain('requester-movie');
    expect(remote.writes.some((write) => write.path.endsWith('/remove'))).toBe(false);
    expect(pendingMemberships('http://maintainerr:6246')).toEqual([]);
  });

  it.each(['recent', 'live'] as const)('withdraws adopted members protected by %s playback', async (protection) => {
    requesterReleasedMedia();
    const remote = mockMaintainerr({ movieMembers: ['requester-movie'] });
    if (protection === 'live') playbackMock.mockResolvedValue(new Set(['requester-movie']));
    else upsertWatchBatch([{
      plexUserId: 'protector', ratingKey: 'requester-movie', plays: 1,
      lastWatched: Math.floor(Date.now() / 1000),
    }]);
    const preview = await adoptMaintainerrMembers([{ collectionId: 10, ratingKey: 'requester-movie' }]);
    expect(preview.items).toContainEqual(expect.objectContaining({
      ratingKey: 'requester-movie', status: 'remove', reason: 'watched_too_recently',
    }));
    await syncMaintainerr();
    expect(remote.members.get(10)).toEqual(new Set());
  });

  it('refuses adoption with unavailable live playback and does not store ownership', async () => {
    requesterReleasedMedia();
    mockMaintainerr({ movieMembers: ['requester-movie'] });
    playbackMock.mockRejectedValue(new Error('activity unavailable'));
    await expect(adoptMaintainerrMembers([{ collectionId: 10, ratingKey: 'requester-movie' }]))
      .rejects.toThrow('activity unavailable');
    expect(getMaintainerrManagedItems()).toEqual({});
  });

  it('does not recover evidence belonging to another Maintainerr instance', async () => {
    requesterReleasedMedia();
    mockMaintainerr({ movieMembers: ['requester-movie'] });
    journalMemberships('http://old-instance:6246', 10, ['requester-movie'], 'add', 'old-plan');
    await syncMaintainerr();
    expect(getMaintainerrManagedItems()['10']).not.toContain('requester-movie');
    expect(pendingMemberships('http://old-instance:6246')).toHaveLength(1);
  });

  it('blocks a URL change while an uncertain write has no ownership yet', () => {
    journalMemberships('http://maintainerr:6246', 10, ['uncertain'], 'add', 'old-plan');
    expect(() => setMaintainerrConfig({ ...getMaintainerrConfig(), url: 'http://other:6246' }))
      .toThrow('before changing the URL');
  });

  it('serializes direct selections, scheduled runs and adoption before remote reads', async () => {
    requesterReleasedMedia();
    const remote = mockMaintainerr({ movieMembers: ['requester-movie'] });
    const fetch = remote.fetchMock.getMockImplementation()!;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    remote.fetchMock.mockImplementation(async (input, init) => { await gate; return fetch(input, init); });
    const run = syncMaintainerr();
    await expect(adoptMaintainerrMembers([{ collectionId: 10, ratingKey: 'requester-movie' }]))
      .rejects.toThrow('mutation already running');
    await expect(syncMaintainerr()).rejects.toThrow('mutation already running');
    release();
    await run;
  });

  it.each(['movie', 'show'] as const)('withdraws a matured %s when another user watches, and restarts observation', async (kind) => {
    const ratingKey = 'shared-title';
    const collectionId = kind === 'movie' ? 10 : 20;
    upsertMediaBatch([{
      ratingKey, sectionId: kind === 'movie' ? 'movies' : 'shows', libraryKind: kind,
      title: 'Shared title', year: 2020, thumb: null, sizeBytes: GB, addedAt: 1,
      guidTmdb: null, guidTvdb: null,
    }]);
    replaceSeerrRequests('inactive-requester', [ratingKey]);
    const remote = mockMaintainerr();
    await syncMaintainerr();
    vi.setSystemTime((BASE + 30 * 86400) * 1000);
    await syncMaintainerr();
    expect(remote.members.get(collectionId)!.has(ratingKey)).toBe(true);
    upsertWatchBatch([{ plexUserId: 'other-viewer', ratingKey, plays: 1,
      lastWatched: BASE + 30 * 86400 }]);
    const preview = await previewMaintainerr();
    expect(preview.items).toContainEqual(expect.objectContaining({
      ratingKey, status: 'remove', reason: 'watched_too_recently',
    }));
    await syncMaintainerr();
    expect(remote.members.get(collectionId)!.has(ratingKey)).toBe(false);
    expect(maintainerrRuleTracking()).toEqual([]);
    vi.setSystemTime((BASE + 210 * 86400) * 1000);
    await syncMaintainerr();
    expect(remote.members.get(collectionId)!.has(ratingKey)).toBe(false);
    expect(maintainerrRuleTracking()).toEqual([expect.objectContaining({
      ratingKey, firstEligibleAt: BASE + 210 * 86400,
    })]);
  });

  it('vetoes live playback for explicit releases and resets automatic observation without cached history', async () => {
    requesterReleasedMedia();
    replaceSeerrRequests('inactive-requester', ['requester-show']);
    const remote = mockMaintainerr();
    await syncMaintainerr();
    playbackMock.mockResolvedValue(new Set(['requester-show']));
    expect((await previewMaintainerr()).items).toContainEqual(expect.objectContaining({
      ratingKey: 'requester-show', status: 'remove', reason: 'watched_too_recently',
    }));
    await syncMaintainerr();
    expect(remote.members.get(20)!.size).toBe(0);
    expect(maintainerrRuleTracking().filter((row) => row.ratingKey === 'requester-show')).toEqual([]);
    await syncMaintainerr();
    expect(remote.members.get(20)!.size).toBe(0);
  });

  it('never writes membership or resets ownership when live playback is unavailable', async () => {
    requesterReleasedMedia();
    const remote = mockMaintainerr();
    await syncMaintainerr();
    const ownership = getMaintainerrManagedItems();
    remote.writes.length = 0;
    playbackMock.mockRejectedValue(new Error('activity unavailable'));
    await expect(syncMaintainerr()).rejects.toThrow('activity unavailable');
    expect(remote.writes).toEqual([]);
    expect(getMaintainerrManagedItems()).toEqual(ownership);
  });

  it('shares preview reads, invalidates on settings changes and never executes a snapshot', async () => {
    requesterReleasedMedia();
    const remote = mockMaintainerr();
    expect(savedMaintainerrPreview()).toBeNull();
    const [first, second] = await Promise.all([previewMaintainerr(), previewMaintainerr()]);
    expect(remote.fetchMock).toHaveBeenCalledTimes(5);
    expect(first.planHash).toBe(second.planHash);
    const saved = savedMaintainerrPreview()!;
    expect(saved).toMatchObject({ snapshot: true, massApproved: false });
    saved.items.length = 0;
    expect(savedMaintainerrPreview()!.items.length).toBeGreaterThan(0);
    writeSetting('test_config_change', 'changed');
    expect(savedMaintainerrPreview()).toBeNull();
    await previewMaintainerr();
    expect(savedMaintainerrPreview()).not.toBeNull();
    fakeBackend.itemExists = async () => { throw new Error('Plex offline'); };
    expect((await previewMaintainerr()).paused).toBe(true);
    expect(savedMaintainerrPreview()!.paused).toBe(false);
    const run = await syncMaintainerr();
    expect(run.message).toContain('paused');
    expect(remote.writes).toEqual([]);
    expect(savedMaintainerrPreview()).toBeNull();
  });

  it('freezes memberships and ownership when a pooled live check fails', async () => {
    const ids = bulkRequesterReleases(12);
    setMaintainerrManagedItems({ '10': [ids[0]] });
    const remote = mockMaintainerr({ movieMembers: [ids[0]] });
    let calls = 0;
    fakeBackend.itemExists = vi.fn(async () => {
      if (++calls === 2) throw new Error('Plex unavailable');
      return true;
    });
    const result = await syncMaintainerr();
    expect(result.message).toContain('paused');
    expect(remote.writes).toEqual([]);
    expect(getMaintainerrManagedItems()).toEqual({ '10': [ids[0]] });
    expect(maintainerrRuleTracking()).toEqual([]);
    expect(calls).toBeLessThan(12);
  });

  it('refills the eight live-check slots and overlaps independent read phases', async () => {
    bulkRequesterReleases(12);
    const remote = mockMaintainerr();
    let finishSlow!: (exists: boolean) => void;
    let finishCollections!: (groups: string[][]) => void;
    let active = 0;
    let peak = 0;
    const check = vi.fn(async () => {
      const index = check.mock.calls.length;
      peak = Math.max(peak, ++active);
      try {
        return index === 1 ? await new Promise<boolean>((resolve) => { finishSlow = resolve; }) : true;
      } finally { active--; }
    });
    fakeBackend.itemExists = check;
    fakeBackend.movieCollections = vi.fn(() => new Promise<string[][]>((resolve) => {
      finishCollections = resolve;
    }));
    const pending = previewMaintainerr();
    await vi.waitFor(() => {
      expect(check).toHaveBeenCalledTimes(12);
      expect(fakeBackend.movieCollections).toHaveBeenCalledTimes(1);
      expect(remote.fetchMock).toHaveBeenCalledTimes(5);
    });
    expect(active).toBe(1);
    expect(peak).toBeLessThanOrEqual(8);
    finishSlow(true);
    finishCollections([]);
    const preview = await pending;
    expect(preview.paused).toBe(false);
    expect(preview.diagnostics).toMatchObject({ candidatesChecked: 12, plexCollectionsRead: 0 });
    expect(preview.diagnostics!.totalMs).toBeGreaterThanOrEqual(0);
    expect(remote.writes).toEqual([]);
  });

  it.each(['returning', 'continuing', 'Returning Series'])('queues %s series for reviewed archiving, never full-title removal', async (status) => {
    requesterReleasedMedia();
    removeDelete('requester', 'requester-show');
    replaceArrItems([{
      ratingKey: 'requester-show', source: 'sonarr', instanceId: 'sonarr', instanceName: 'Sonarr',
      arrId: 4, monitored: true, status, quality: null, qualityKind: 'profile',
      rootFolder: null, arrSizeBytes: 15 * GB, tags: [],
    }]);
    const remote = mockMaintainerr({ showMembers: ['requester-show'] });
    expect((await archiveDashboard()).targets).toContainEqual(expect.objectContaining({
      ratingKey: 'requester-show', observationStatus: 'waiting_for_sync', dueAt: null,
    }));
    expect(await previewArchive('requester-show', 'admin')).toMatchObject({ ready: false });
    expect(maintainerrRuleTracking()).toEqual([]);
    await syncMaintainerr();
    expect(remote.members.get(20)!.has('requester-show')).toBe(false);
    expect(maintainerrRuleTracking()).toContainEqual(expect.objectContaining({ ratingKey: 'requester-show' }));
    const firstEligibleAt = maintainerrRuleTracking().find((row) => row.ratingKey === 'requester-show')!.firstEligibleAt;
    const dueAt = firstEligibleAt + getMaintainerrConfig().automaticRules.show.observationDays * 86400;
    expect((await archiveDashboard()).targets).toContainEqual(expect.objectContaining({
      ratingKey: 'requester-show', observationStatus: 'observing', firstEligibleAt, dueAt,
    }));
    expect(await previewArchive('requester-show', 'admin')).toMatchObject({ ready: false });
    createArchiveRun({
      id: 'too-early-preview', ratingKey: 'requester-show', requestedBy: 'admin',
      releaseMode: 'archive_existing', status: 'previewed', instanceId: 'sonarr', arrId: 4,
      planHash: 'previous-plan', preview: {},
    });
    expect(await executeArchive('too-early-preview', 'admin')).toMatchObject({ ok: false });
    // Subsequent jobs must preserve the clock after the remote removal. The
    // archive-only title no longer appears anywhere in the Maintainerr preview.
    vi.setSystemTime((BASE + 10 * 86400) * 1000);
    await syncMaintainerr();
    expect((await previewMaintainerr()).items).not.toContainEqual(expect.objectContaining({ ratingKey: 'requester-show' }));
    expect(maintainerrRuleTracking()).toContainEqual(expect.objectContaining({ ratingKey: 'requester-show', firstEligibleAt }));
    vi.setSystemTime((BASE + 30 * 86400) * 1000);
    expect((await archiveDashboard()).targets).toContainEqual(expect.objectContaining({
      ratingKey: 'requester-show', effectiveMode: 'archive_existing', requestedModes: [], observationStatus: 'ready', dueAt,
    }));
    createArchiveRun({
      id: 'automatic-preview', ratingKey: 'requester-show', requestedBy: 'admin',
      releaseMode: 'archive_existing', status: 'previewed', instanceId: 'sonarr', arrId: 4,
      planHash: 'previous-plan', preview: {},
    });
    await syncMaintainerr();
    expect(remote.members.get(20)!.has('requester-show')).toBe(false);
    expect((await archiveDashboard()).targets).toContainEqual(expect.objectContaining({ ratingKey: 'requester-show' }));
    writeSetting('watch_source_fingerprint', 'untrusted');
    expect((await archiveDashboard()).targets).toEqual([]);
    writeSetting('watch_source_fingerprint', getWatchSourceFingerprint()!);
    const config = getMaintainerrConfig();
    setMaintainerrConfig({ ...config, automaticRules: {
      ...config.automaticRules, show: { ...config.automaticRules.show, requesterEnabled: false, globalEnabled: false },
    } });
    expect((await archiveDashboard()).targets).toEqual([]);
    setMaintainerrConfig(config);
    addKeep('protector', 'requester-show');
    expect((await archiveDashboard()).targets).toEqual([]);
    expect(await previewArchive('requester-show', 'admin')).toMatchObject({ ready: false });
    expect(await executeArchive('automatic-preview', 'admin')).toMatchObject({ ok: false });
  });

  it('does not mature archive-only series that are missing from the live inventory', async () => {
    requesterReleasedMedia();
    removeDelete('requester', 'requester-show');
    replaceArrItems([{
      ratingKey: 'requester-show', source: 'sonarr', instanceId: 'sonarr', instanceName: 'Sonarr',
      arrId: 4, monitored: true, status: 'continuing', quality: null, qualityKind: 'profile',
      rootFolder: null, arrSizeBytes: 15 * GB, tags: [],
    }]);
    mockMaintainerr();
    await syncMaintainerr();
    expect(maintainerrRuleTracking()).toContainEqual(expect.objectContaining({ ratingKey: 'requester-show' }));
    fakeBackend.itemExists = async (ratingKey) => ratingKey !== 'requester-show';
    vi.setSystemTime((BASE + 30 * 86400) * 1000);
    await syncMaintainerr();
    expect(maintainerrRuleTracking()).not.toContainEqual(expect.objectContaining({ ratingKey: 'requester-show' }));
    expect((await archiveDashboard()).targets).toContainEqual(expect.objectContaining({
      ratingKey: 'requester-show', observationStatus: 'waiting_for_sync', dueAt: null,
    }));
    expect(await previewArchive('requester-show', 'admin')).toMatchObject({ ready: false });
  });

  function plexCollectionMedia(): void {
    requesterReleasedMedia();
    removeDelete('requester', 'requester-movie');
    upsertMediaBatch([{
      ratingKey: 'movie-1', sectionId: 'movies', libraryKind: 'movie', title: 'Other Marvel film',
      year: 2025, thumb: null, sizeBytes: GB, addedAt: 1, guidTmdb: '1', guidTvdb: null,
    }]);
    fakeBackend.movieCollections = async () => [['requester-movie', 'movie-1']];
  }

  it('protects Plex collections until all members finish observation', async () => {
    plexCollectionMedia();
    upsertWatchBatch([{ ratingKey: 'movie-1', plexUserId: 'viewer', plays: 1, lastWatched: BASE }]);
    const remote = mockMaintainerr();
    await syncMaintainerr();
    vi.setSystemTime((BASE + 30 * 86400) * 1000);
    expect((await previewMaintainerr()).items).toContainEqual(expect.objectContaining({
      ratingKey: 'requester-movie', status: 'blocked_collection', reason: 'plex_collection_protected',
      collectionBlockers: [{ ratingKey: 'movie-1', title: 'Other Marvel film', year: 2025, reason: 'watched_too_recently' }],
    }));
    await syncMaintainerr();
    expect([...remote.members.get(10)!]).toEqual([]);
    vi.setSystemTime((BASE + 541 * 86400) * 1000);
    await syncMaintainerr();
    vi.setSystemTime((BASE + 571 * 86400) * 1000);
    await syncMaintainerr();
    expect([...remote.members.get(10)!].sort()).toEqual(['movie-1', 'requester-movie']);
  });

  it('propagates rating protection through overlapping collections without creating Keeps', async () => {
    plexCollectionMedia();
    setRadarrInstances([{ id: 'r1', name: 'Radarr', url: 'http://radarr', apiKey: 'key' }]);
    setMaintainerrConfig({ ...getMaintainerrConfig(), ratingProtection: mergeRatingProtection({ imdb: { enabled: true } }) });
    refreshMovieRatings('r1', [{ ratingKey: 'movie-1', ratings: [{ source: 'imdb', score: 8.4, votes: 25000 }] }]);
    fakeBackend.movieCollections = async () => [['requester-movie', 'bridge'], ['bridge', 'movie-1']];
    const remote = mockMaintainerr();
    await syncMaintainerr();
    vi.setSystemTime((BASE + 30 * 86400) * 1000);
    const preview = await previewMaintainerr();
    expect(preview.items).toContainEqual(expect.objectContaining({ ratingKey: 'movie-1', status: 'blocked_rating', reason: 'rating_protected' }));
    expect(preview.items).toContainEqual(expect.objectContaining({
      ratingKey: 'requester-movie', status: 'blocked_collection',
      collectionBlockers: expect.arrayContaining([expect.objectContaining({
        ratingKey: 'movie-1', reason: 'rating_protected', ratings: [expect.objectContaining({ score: 8.4, votes: 25000, source: 'imdb' })],
      })]),
    }));
    await syncMaintainerr();
    expect([...remote.members.get(10)!]).toEqual([]);
  });

  it('allows explicit releases to bypass ratings, but never real Keeps', async () => {
    requesterReleasedMedia();
    setRadarrInstances([{ id: 'r1', name: 'Radarr', url: 'http://radarr', apiKey: 'key' }]);
    setMaintainerrConfig({ ...getMaintainerrConfig(), ratingProtection: mergeRatingProtection({ imdb: { enabled: true } }) });
    refreshMovieRatings('r1', [{ ratingKey: 'requester-movie', ratings: [{ source: 'imdb', score: 9, votes: 50000 }] }]);
    mockMaintainerr();
    expect((await previewMaintainerr()).items).toContainEqual(expect.objectContaining({ ratingKey: 'requester-movie', status: 'add' }));
    addKeep('protector', 'requester-movie');
    expect((await previewMaintainerr()).items).toContainEqual(expect.objectContaining({ ratingKey: 'requester-movie', status: 'blocked_keep' }));
  });

  it('withdraws rating-protected automatic owned members but not foreign members', async () => {
    plexCollectionMedia();
    fakeBackend.movieCollections = async () => [];
    setRadarrInstances([{ id: 'r1', name: 'Radarr', url: 'http://radarr', apiKey: 'key' }]);
    setMaintainerrConfig({ ...getMaintainerrConfig(), ratingProtection: mergeRatingProtection({ tmdb: { enabled: true } }) });
    refreshMovieRatings('r1', [{ ratingKey: 'requester-movie', ratings: [{ source: 'tmdb', score: 8, votes: 1000 }] }]);
    setMaintainerrManagedItems({ '10': ['requester-movie'] });
    const remote = mockMaintainerr({ movieMembers: ['requester-movie', 'movie-1'] });
    expect((await previewMaintainerr()).items).toContainEqual(expect.objectContaining({ ratingKey: 'requester-movie', status: 'remove', reason: 'rating_protected' }));
    await syncMaintainerr();
    expect([...remote.members.get(10)!]).toEqual(['movie-1']);
  });

  it('withdraws owned automatic members but leaves foreign members untouched', async () => {
    plexCollectionMedia();
    addKeep('protector', 'movie-1');
    setMaintainerrManagedItems({ '10': ['requester-movie'] });
    const remote = mockMaintainerr({ movieMembers: ['requester-movie', 'movie-1'] });
    expect((await previewMaintainerr()).items).toContainEqual(expect.objectContaining({
      ratingKey: 'requester-movie', status: 'remove', reason: 'plex_collection_protected',
      collectionBlockers: [{ ratingKey: 'movie-1', title: 'Other Marvel film', year: 2025, reason: 'global_keep' }],
    }));
    await syncMaintainerr();
    expect([...remote.members.get(10)!]).toEqual(['movie-1']);
  });

  it('shows a collection Keep blocker separately from a direct Keep', async () => {
    plexCollectionMedia();
    addKeep('protector', 'movie-1');
    mockMaintainerr();
    await syncMaintainerr();
    vi.setSystemTime((BASE + 30 * 86400) * 1000);
    const preview = await previewMaintainerr();
    expect(preview.items).toContainEqual(expect.objectContaining({
      ratingKey: 'requester-movie', status: 'blocked_collection',
      collectionBlockers: [{ ratingKey: 'movie-1', title: 'Other Marvel film', year: 2025, reason: 'global_keep' }],
    }));
    expect(preview.summary.blocked_collection).toBeGreaterThan(0);
    expect(preview.collections[0].add).toBe(0);
  });

  it('passes only movie destinations in the current library as collection exclusions', async () => {
    plexCollectionMedia();
    const readCollections = vi.fn().mockResolvedValue([]);
    fakeBackend.movieCollections = readCollections;
    mockMaintainerr();
    await previewMaintainerr();
    expect(readCollections).toHaveBeenCalledWith('movies', expect.any(Object), ['Keeparr movies']);
  });

  it('propagates protection across overlapping collections and allows explicit releases', async () => {
    plexCollectionMedia();
    fakeBackend.movieCollections = async () => [
      ['requester-movie', 'movie-1'], ['movie-1', 'unknown-film'],
    ];
    mockMaintainerr();
    await syncMaintainerr();
    vi.setSystemTime((BASE + 30 * 86400) * 1000);
    expect((await previewMaintainerr()).items).toContainEqual(expect.objectContaining({
      ratingKey: 'requester-movie', status: 'blocked_collection', reason: 'plex_collection_protected',
      collectionBlockers: expect.arrayContaining([
        { ratingKey: 'unknown-film', title: 'Media unknown-film', year: null, reason: 'collection_member_ineligible' },
      ]),
    }));
    addDelete('requester', 'requester-movie');
    expect((await previewMaintainerr()).items).toContainEqual(expect.objectContaining({
      ratingKey: 'requester-movie', status: 'add',
    }));
  });

  it('pauses without membership writes when live collection reads fail', async () => {
    plexCollectionMedia();
    fakeBackend.movieCollections = async () => { throw new Error('Plex unavailable'); };
    const remote = mockMaintainerr({ movieMembers: ['requester-movie'] });
    setMaintainerrManagedItems({ '10': ['requester-movie'] });
    await syncMaintainerr();
    vi.setSystemTime((BASE + 30 * 86400) * 1000);
    expect(await previewMaintainerr()).toMatchObject({ paused: true });
    await syncMaintainerr();
    expect(remote.writes).toEqual([]);
  });

  it('uses separate observation periods for movie and show automatic rules', async () => {
    requesterReleasedMedia();
    // Keep only the automatic source, not explicit requester releases.
    removeDelete('requester', 'requester-movie');
    removeDelete('requester', 'requester-show');
    const config = getMaintainerrConfig();
    config.automaticRules.movie.observationDays = 2;
    config.automaticRules.show.observationDays = 4;
    setMaintainerrConfig(config);
    mockMaintainerr();
    await syncMaintainerr();
    vi.setSystemTime((BASE + 2 * 86400) * 1000);
    // The watch source must still be trusted after advancing the clock.
    setJobState('watch', { lastStatus: 'ok', lastRun: BASE + 2 * 86400 });
    const preview = await previewMaintainerr();
    expect(preview.items).toContainEqual(expect.objectContaining({
      ratingKey: 'requester-movie', status: 'add',
    }));
    expect(preview.items).toContainEqual(expect.objectContaining({
      ratingKey: 'requester-show', status: 'tracking', dueAt: BASE + 4 * 86400,
    }));
  });
  it('executes only one selected addition from a mass-blocked plan', async () => {
    const ids = bulkRequesterReleases(10);
    const remote = mockMaintainerr();
    const preview = await previewMaintainerr();
    expect(preview.massBlocked).toBe(true);
    await syncMaintainerr({
      planHash: preview.planHash,
      operations: [{ collectionId: 10, ratingKey: ids[0], action: 'add' }],
    });
    expect([...remote.members.get(10)!]).toEqual([ids[0]]);
    expect(getMaintainerrManagedItems()['10']).toEqual([ids[0]]);
    expect((await previewMaintainerr()).totalChanges).toBe(9);
  });

  it('rejects a stale selection before changing any membership', async () => {
    bulkRequesterReleases(10);
    const remote = mockMaintainerr();
    await expect(syncMaintainerr({
      planHash: 'outdated',
      operations: [{ collectionId: 10, ratingKey: 'bulk-1', action: 'add' }],
    })).rejects.toThrow('Maintainerr selection is stale.');
    expect(remote.writes).toEqual([]);
  });

  it('preserves unselected removals and their ownership', async () => {
    releasedMedia();
    const remote = mockMaintainerr({ movieMembers: ['movie-1'], showMembers: ['show-1'] });
    setMaintainerrManagedItems({ '10': ['movie-1'], '20': ['show-1'] });
    addKeep('member', 'movie-1');
    addKeep('member', 'show-1');
    const preview = await previewMaintainerr();
    await syncMaintainerr({
      planHash: preview.planHash,
      operations: [{ collectionId: 10, ratingKey: 'movie-1', action: 'remove' }],
    });
    expect([...remote.members.get(10)!]).toEqual([]);
    expect([...remote.members.get(20)!]).toEqual(['show-1']);
    expect(getMaintainerrManagedItems()['20']).toEqual(['show-1']);
    expect((await previewMaintainerr()).items).toContainEqual(expect.objectContaining({
      ratingKey: 'show-1', status: 'remove',
    }));
  });

  it('returns a paused empty preview when the hand-off is not configured', async () => {
    setMaintainerrConfig({
      url: '', movieCollectionId: null, showCollectionId: null,
      watchAgeDays: 180, enabled: false,
    });

    const preview = await previewMaintainerr();

    expect(preview).toMatchObject({
      paused: true, pauseReason: 'not_configured', collections: [], items: [],
    });
    expect(preview.summary.add).toBe(0);
  });

  it('discovers collections without writing anything', async () => {
    const { writes } = mockMaintainerr();
    const result = await testMaintainerr('http://maintainerr:6246');
    expect(result).toMatchObject({ ok: true, collections });
    expect(writes).toEqual([]);
  });

  it('reports the Maintainerr endpoint clearly when a request times out', async () => {
    const timeout = new DOMException('The operation was aborted due to timeout', 'TimeoutError');
    const fetchMock = vi.fn().mockRejectedValue(timeout);
    vi.stubGlobal('fetch', fetchMock);

    const result = await testMaintainerr('http://maintainerr:6246');

    expect(result).toEqual({
      ok: false,
      message: 'Maintainerr /api/collections/overlay-data timed out after 60 seconds.',
    });
    const signal = fetchMock.mock.calls[0][1]?.signal as AbortSignal;
    expect(signal).toBeInstanceOf(AbortSignal);
  });

  it('also maps an aborted Maintainerr request to the endpoint timeout message', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockRejectedValue(new DOMException('This operation was aborted', 'AbortError'))
    );

    const result = await testMaintainerr('http://maintainerr:6246');

    expect(result.message).toBe(
      'Maintainerr /api/collections/overlay-data timed out after 60 seconds.'
    );
  });

  it('adds released movies and shows as manual collection members only', async () => {
    releasedMedia();
    const { members, writes } = mockMaintainerr();

    await expect(syncMaintainerr()).resolves.toMatchObject({ result: 2 });
    expect([...members.get(10)!]).toEqual(['movie-1']);
    expect([...members.get(20)!]).toEqual(['show-1']);
    expect(writes.map((write) => write.path)).toEqual([
      '/api/collections/add',
      '/api/collections/add',
    ]);
    expect(writes.every((write) => write.body.manual === true)).toBe(true);
    expect(getMaintainerrManagedItems()).toEqual({
      '10': ['movie-1'],
      '20': ['show-1'],
    });
  });

  it('previews the exact add plan without writing membership or ownership', async () => {
    requesterReleasedMedia();
    const remote = mockMaintainerr();

    const preview = await previewMaintainerr();

    expect(preview.paused).toBe(false);
    expect(preview.summary.add).toBe(2);
    expect(preview.collections).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 10, selected: true, add: 1, remove: 0 }),
      expect.objectContaining({ id: 20, selected: true, add: 1, remove: 0 }),
    ]));
    expect(preview.items).toEqual(expect.arrayContaining([
      expect.objectContaining({
        ratingKey: 'requester-movie', status: 'add', reason: 'never_watched',
      }),
    ]));
    expect(remote.writes).toEqual([]);
    expect(getMaintainerrManagedItems()).toEqual({});
  });

  it('excludes Sonarr archive releases from every Maintainerr candidate source', async () => {
    requesterReleasedMedia();
    addDelete('requester', 'requester-show', 'archive_existing');
    const remote = mockMaintainerr();

    const preview = await previewMaintainerr();

    expect(preview.requesterReleases).toBe(1);
    expect(preview.items).toEqual(expect.arrayContaining([
      expect.objectContaining({ ratingKey: 'requester-movie', status: 'add' }),
    ]));
    expect(preview.items.some((item) => item.ratingKey === 'requester-show')).toBe(false);
    expect(preview.collections.find((row) => row.id === 20)).toMatchObject({
      desired: 0, add: 0,
    });
    expect(remote.writes).toEqual([]);
  });

  it('withdraws a Keeparr-owned show after it switches to Sonarr archiving', async () => {
    requesterReleasedMedia();
    const remote = mockMaintainerr();
    await syncMaintainerr();
    remote.writes.length = 0;
    addDelete('requester', 'requester-show', 'archive_existing');

    const preview = await previewMaintainerr();

    expect(preview.items).toEqual(expect.arrayContaining([
      expect.objectContaining({
        ratingKey: 'requester-show', status: 'remove', reason: 'sonarr_archive_workflow',
      }),
    ]));
    expect((await syncMaintainerr()).result).toBe(1);
    expect([...remote.members.get(10)!]).toEqual(['requester-movie']);
    expect([...remote.members.get(20)!]).toEqual([]);
    expect(remote.writes).toEqual([
      expect.objectContaining({ path: '/api/collections/remove' }),
    ]);
    expect(getMaintainerrManagedItems()).toEqual({
      '10': ['requester-movie'],
      '20': [],
    });
    expect(recentMaintainerrHistory()).toEqual(expect.arrayContaining([
      expect.objectContaining({
        eventType: 'membership_removed', ratingKey: 'requester-show',
        reason: 'sonarr_archive_workflow',
      }),
    ]));
  });

  it('removes an archived show that was already a manual collection member', async () => {
    requesterReleasedMedia();
    addDelete('requester', 'requester-show', 'archive_existing');
    addKeep('protector', 'requester-movie');
    const remote = mockMaintainerr({ showMembers: ['requester-show'] });

    const preview = await previewMaintainerr();

    expect(preview.items).toEqual(expect.arrayContaining([
      expect.objectContaining({
        ratingKey: 'requester-show', source: 'manual',
        status: 'remove', reason: 'sonarr_archive_workflow',
      }),
    ]));
    expect(preview.collections.find((row) => row.id === 20)).toMatchObject({ remove: 1 });
    expect((await syncMaintainerr()).result).toBe(1);
    expect([...remote.members.get(20)!]).toEqual([]);
    expect(remote.writes).toEqual([
      expect.objectContaining({ path: '/api/collections/remove' }),
    ]);
  });

  it('keeps the full-title Maintainerr workflow when remove_title wins a conflict', async () => {
    requesterReleasedMedia();
    addDelete('requester', 'requester-show', 'archive_existing');
    addDelete('other-requester', 'requester-show', 'remove_title');
    const remote = mockMaintainerr();

    const preview = await previewMaintainerr();

    expect(preview.requesterReleases).toBe(2);
    expect(preview.items).toEqual(expect.arrayContaining([
      expect.objectContaining({ ratingKey: 'requester-show', status: 'add' }),
    ]));
    expect(preview.collections.find((row) => row.id === 20)).toMatchObject({
      desired: 1, add: 1,
    });
    expect(remote.writes).toEqual([]);
  });

  it('tracks automatic watch-rule matches for 30 days before handing them off', async () => {
    upsertMediaBatch([{
      ratingKey: 'automatic', sectionId: 'movies', libraryKind: 'movie',
      title: 'Automatic', year: 2024, thumb: null, sizeBytes: 5 * GB, addedAt: 1,
      guidTmdb: '99', guidTvdb: null,
    }]);
    replaceSeerrRequests('requester', ['automatic']);
    const remote = mockMaintainerr();

    const preview = await previewMaintainerr();
    expect(preview).toMatchObject({ observationDays: 30 });
    expect(preview.items).toEqual(expect.arrayContaining([
      expect.objectContaining({
        ratingKey: 'automatic', source: 'automatic', status: 'tracking',
        reason: 'observing_automatic_rules', dueAt: BASE + 30 * 86400,
      }),
    ]));
    expect(maintainerrRuleTracking()).toEqual([]);
    expect(remote.writes).toEqual([]);

    await syncMaintainerr();
    expect(maintainerrRuleTracking()).toHaveLength(2);
    expect([...remote.members.get(10)!]).toEqual([]);
    vi.setSystemTime((BASE + 30 * 86400 - 1) * 1000);
    await syncMaintainerr();
    expect([...remote.members.get(10)!]).toEqual([]);

    vi.setSystemTime((BASE + 30 * 86400) * 1000);
    const result = await syncMaintainerr();
    expect(result.result).toBe(1);
    expect([...remote.members.get(10)!]).toEqual(['automatic']);
    expect(recentMaintainerrHistory()).toEqual(expect.arrayContaining([
      expect.objectContaining({
        eventType: 'membership_added', ratingKey: 'automatic',
        reason: 'automatic_rules_met',
      }),
    ]));
  });

  it('resets automatic tracking when a Keep or recent requester watch breaks the rules', async () => {
    upsertMediaBatch([{
      ratingKey: 'automatic', sectionId: 'movies', libraryKind: 'movie',
      title: 'Automatic', year: 2024, thumb: null, sizeBytes: 5 * GB, addedAt: 1,
      guidTmdb: '99', guidTvdb: null,
    }]);
    replaceSeerrRequests('requester', ['automatic']);
    mockMaintainerr();
    await syncMaintainerr();
    expect(maintainerrRuleTracking()).toHaveLength(2);

    addKeep('protector', 'automatic');
    await syncMaintainerr();
    expect(maintainerrRuleTracking()).toEqual([]);

    // A fresh database scenario without Keep: a recent requester watch breaks
    // both requester-specific and server-wide inactivity.
    __setTestDbToMemory();
    upsertMediaBatch([{
      ratingKey: 'automatic', sectionId: 'movies', libraryKind: 'movie',
      title: 'Automatic', year: 2024, thumb: null, sizeBytes: 5 * GB, addedAt: 1,
      guidTmdb: '99', guidTvdb: null,
    }]);
    replaceSeerrRequests('requester', ['automatic']);
    setMaintainerrConfig({
      url: 'http://maintainerr:6246', movieCollectionId: 10,
      showCollectionId: 20, watchAgeDays: 180, observationDays: 30, enabled: true,
    });
    writeSetting('tautulli_url', 'http://tautulli:8181');
    writeSetting('tautulli_api_key', 'watch-key');
    writeSetting('watch_source_fingerprint', getWatchSourceFingerprint()!);
    mockMaintainerr();
    await syncMaintainerr();
    expect(maintainerrRuleTracking()).toHaveLength(2);
    upsertWatchBatch([{
      plexUserId: 'requester', ratingKey: 'automatic', plays: 1,
      lastWatched: BASE,
    }]);
    await syncMaintainerr();
    expect(maintainerrRuleTracking()).toEqual([]);
  });

  it('does not advance automatic tracking while watch data is untrusted', async () => {
    upsertMediaBatch([{
      ratingKey: 'automatic', sectionId: 'movies', libraryKind: 'movie',
      title: 'Automatic', year: 2024, thumb: null, sizeBytes: 5 * GB, addedAt: 1,
      guidTmdb: '99', guidTvdb: null,
    }]);
    replaceSeerrRequests('requester', ['automatic']);
    mockMaintainerr();
    writeSetting('watch_source_fingerprint', 'different-source');

    await syncMaintainerr();

    expect(maintainerrRuleTracking()).toEqual([]);
  });

  it('does not start automatic tracking outside the selected target libraries', async () => {
    upsertMediaBatch([{
      ratingKey: 'outside-auto', sectionId: 'other-movies', libraryKind: 'movie',
      title: 'Outside automatic', year: 2024, thumb: null, sizeBytes: 5 * GB,
      addedAt: 1, guidTmdb: '100', guidTvdb: null,
    }]);
    replaceSeerrRequests('requester', ['outside-auto']);
    mockMaintainerr();

    const preview = await previewMaintainerr();
    expect(preview.items.some((item) => item.ratingKey === 'outside-auto')).toBe(false);
    await syncMaintainerr();
    expect(maintainerrRuleTracking()).toEqual([]);
  });

  it('blocks a mass-change plan until that exact plan is approved once', async () => {
    const ids = bulkRequesterReleases(10);
    const remote = mockMaintainerr();

    const blocked = await previewMaintainerr();
    expect(blocked).toMatchObject({ massBlocked: true, massApproved: false, totalChanges: 10 });
    const blockedRun = await syncMaintainerr();
    expect(blockedRun.message).toContain('require approval');
    expect(remote.writes).toEqual([]);
    expect(recentMaintainerrHistory().filter((row) => row.eventType === 'mass_blocked'))
      .toHaveLength(1);

    const check = vi.fn(async () => true);
    fakeBackend.itemExists = check;
    remote.fetchMock.mockClear();
    const approved = await approveCurrentMaintainerrPlan(blocked.planHash);
    expect(check).toHaveBeenCalledTimes(10);
    expect(remote.fetchMock).toHaveBeenCalledTimes(5);
    expect(approved).toMatchObject({ massBlocked: true, massApproved: true });
    expect(approved.history[0].eventType).toBe('mass_approved');
    const result = await syncMaintainerr();
    expect(result.result).toBe(10);
    expect([...remote.members.get(10)!].sort()).toEqual(ids.sort());
    expect(recentMaintainerrHistory().filter((row) => row.eventType === 'membership_added'))
      .toHaveLength(10);

    // The approval was consumed; if the same operations were needed again they
    // would require a fresh approval rather than silently reusing the old one.
    expect((await previewMaintainerr()).massApproved).toBe(false);
  });

  it('runs large additions without approval only when explicitly disabled, preserving Keep vetoes', async () => {
    const ids = bulkRequesterReleases(12);
    addKeep('protector', ids[0]);
    setMaintainerrConfig({ ...getMaintainerrConfig(), requireMassApproval: false });
    const remote = mockMaintainerr();
    expect(await previewMaintainerr()).toMatchObject({ massBlocked: false, massApproved: false, totalChanges: 11 });
    expect((await syncMaintainerr()).result).toBe(11);
    expect([...remote.members.get(10)!].sort()).toEqual(ids.slice(1).sort());
    expect(remote.writes.map((write) => (write.body.media as unknown[]).length)).toEqual([5, 5, 1]);
  });

  it('keeps mass approval enabled for absent or malformed persisted settings', async () => {
    bulkRequesterReleases(12);
    mockMaintainerr();
    expect(getMaintainerrConfig().requireMassApproval).toBe(true);
    for (const stored of ['garbage', '0', '', 'False']) {
      writeSetting('maintainerr_require_mass_approval', stored);
      expect(getMaintainerrConfig().requireMassApproval).toBe(true);
      expect((await previewMaintainerr()).massBlocked).toBe(true);
    }
  });

  it('does not bypass uncertain writes or re-add gates when mass approval is disabled', async () => {
    const ids = bulkRequesterReleases(12);
    setMaintainerrConfig({ ...getMaintainerrConfig(), requireMassApproval: false });
    setMaintainerrManagedItems({ '10': [ids[0]] });
    const remote = mockMaintainerr();
    const preview = await previewMaintainerr();
    expect(preview.items).toContainEqual(expect.objectContaining({ ratingKey: ids[0], status: 'readd_blocked' }));
    journalMemberships('http://maintainerr:6246', 10, [ids[1]], 'add', 'uncertain');
    await expect(syncMaintainerr()).rejects.toThrow('unconfirmed outcome');
    expect(remote.writes).toEqual([]);
    expect(pendingMemberships('http://maintainerr:6246')).toHaveLength(1);
  });

  it('clears approvals when toggled and restores mass blocking when re-enabled', async () => {
    bulkRequesterReleases(12);
    mockMaintainerr();
    await approveDisplayedPlan();
    expect(getMaintainerrApprovedPlanHash()).not.toBeNull();
    setMaintainerrConfig({ ...getMaintainerrConfig(), requireMassApproval: false });
    expect(getMaintainerrApprovedPlanHash()).toBeNull();
    expect((await previewMaintainerr()).massBlocked).toBe(false);
    setMaintainerrConfig({ ...getMaintainerrConfig(), requireMassApproval: true });
    expect(await previewMaintainerr()).toMatchObject({ massBlocked: true, massApproved: false });
  });

  it('runs large owned membership removals without mass approval when disabled', async () => {
    const ids = bulkRequesterReleases(12);
    setMaintainerrManagedItems({ '10': ids });
    const remote = mockMaintainerr({ movieMembers: ids });
    setMaintainerrConfig({ ...getMaintainerrConfig(), enabled: false, requireMassApproval: false });
    expect(await previewMaintainerr()).toMatchObject({ massBlocked: false, totalChanges: 12 });
    expect((await syncMaintainerr()).result).toBe(12);
    expect([...remote.members.get(10)!]).toEqual([]);
  });

  it('does not approve a new mass plan when the displayed hash is stale', async () => {
    bulkRequesterReleases(10);
    const remote = mockMaintainerr();
    const displayed = await previewMaintainerr();
    bulkRequesterReleases(11);
    const changed = await previewMaintainerr();
    expect(changed.massBlocked).toBe(true);
    expect(changed.planHash).not.toBe(displayed.planHash);
    await expect(approveCurrentMaintainerrPlan(displayed.planHash)).rejects.toThrow('mass approval is stale');
    expect(getMaintainerrApprovedPlanHash()).toBeNull();
    expect(recentMaintainerrHistory()).toEqual([]);
    expect(remote.writes).toEqual([]);
    expect((await approveCurrentMaintainerrPlan(changed.planHash)).massApproved).toBe(true);
  });

  it('invalidates a mass approval when the planned operations change', async () => {
    bulkRequesterReleases(10);
    const remote = mockMaintainerr();
    const approved = await approveDisplayedPlan();
    const oldHash = approved.planHash;
    bulkRequesterReleases(11);

    const changed = await previewMaintainerr();
    expect(changed.planHash).not.toBe(oldHash);
    expect(changed).toMatchObject({ massBlocked: true, massApproved: false, totalChanges: 11 });
    const result = await syncMaintainerr();
    expect(result.message).toContain('require approval');
    expect(remote.writes).toEqual([]);
    expect(getMaintainerrApprovedPlanHash()).toBeNull();
  });

  it('blocks an unexpected remote removal until its one-time re-add is approved', async () => {
    requesterReleasedMedia();
    const remote = mockMaintainerr();
    await syncMaintainerr();
    remote.writes.length = 0;
    remote.members.get(10)!.delete('requester-movie');

    const blocked = await previewMaintainerr();
    expect(blocked.items).toEqual(expect.arrayContaining([
      expect.objectContaining({
        ratingKey: 'requester-movie', status: 'readd_blocked',
        reason: 'unexpected_remote_removal',
      }),
    ]));
    expect(blocked.collections.find((row) => row.id === 10)?.add).toBe(0);
    const blockedRun = await syncMaintainerr();
    expect(blockedRun.result).toBe(0);
    expect(remote.writes).toEqual([]);
    expect(getMaintainerrManagedItems()['10']).toEqual(['requester-movie']);

    const check = vi.fn(async () => true);
    fakeBackend.itemExists = check;
    remote.fetchMock.mockClear();
    const approved = await approveCurrentMaintainerrReadd(10, 'requester-movie');
    expect(check).toHaveBeenCalledTimes(2);
    expect(remote.fetchMock).toHaveBeenCalledTimes(5);
    expect(approved.summary.readd_blocked).toBe(0);
    expect(approved.summary.add).toBe(1);
    expect(approved.collections.find((row) => row.id === 10)?.add).toBe(1);
    expect(approved.items).toEqual(expect.arrayContaining([
      expect.objectContaining({
        ratingKey: 'requester-movie', status: 'add', reason: 'readd_approved',
      }),
    ]));
    const result = await syncMaintainerr();
    expect(result.result).toBe(1);
    expect([...remote.members.get(10)!]).toEqual(['requester-movie']);
    expect(remote.writes).toHaveLength(1);
    expect(recentMaintainerrHistory()).toEqual(expect.arrayContaining([
      expect.objectContaining({ eventType: 'readd_approved', ratingKey: 'requester-movie' }),
      expect.objectContaining({ eventType: 'membership_added', reason: 'readd_approved' }),
    ]));
    remote.members.get(10)!.delete('requester-movie');
    expect((await previewMaintainerr()).items).toEqual(expect.arrayContaining([
      expect.objectContaining({ ratingKey: 'requester-movie', status: 'readd_blocked' }),
    ]));
  });

  it('approves only selected blocked members once without remote writes and deduplicates selections', async () => {
    const ids = bulkRequesterReleases(3);
    const remote = mockMaintainerr();
    await syncMaintainerr();
    for (const id of ids) remote.members.get(10)!.delete(id);
    remote.writes.length = 0;
    const members = ids.slice(0, 2).map((ratingKey) => ({ collectionId: 10, ratingKey }));
    const approved = await approveCurrentMaintainerrReadds([...members, members[0]]);
    expect(approved.summary.add).toBe(2);
    expect(approved.summary.readd_blocked).toBe(1);
    expect(remote.writes).toEqual([]);
    expect(recentMaintainerrHistory().filter((row) => row.eventType === 'readd_approved')).toHaveLength(2);
    await syncMaintainerr();
    expect([...remote.members.get(10)!].sort()).toEqual(ids.slice(0, 2).sort());
    for (const id of ids) remote.members.get(10)!.delete(id);
    expect((await previewMaintainerr()).summary.readd_blocked).toBe(3);
  });

  it('rejects an entire stale bulk selection without partial approvals or bypassing Keep', async () => {
    const ids = bulkRequesterReleases(2);
    const remote = mockMaintainerr();
    await syncMaintainerr();
    for (const id of ids) remote.members.get(10)!.delete(id);
    addKeep('requester', ids[1]);
    await expect(approveCurrentMaintainerrReadds(ids.map((ratingKey) => ({ collectionId: 10, ratingKey }))))
      .rejects.toThrow('Maintainerr re-add is not currently blocked.');
    expect(recentMaintainerrHistory().filter((row) => row.eventType === 'readd_approved')).toHaveLength(0);
    const preview = await previewMaintainerr();
    expect(preview.summary.readd_blocked).toBe(1);
    expect(preview.summary.add).toBe(0);
  });

  it('deduplicates repeated re-add block history during scheduled runs', async () => {
    requesterReleasedMedia();
    const remote = mockMaintainerr();
    await syncMaintainerr();
    remote.members.get(10)!.delete('requester-movie');
    await syncMaintainerr();
    await syncMaintainerr();
    expect(recentMaintainerrHistory().filter((row) =>
      row.eventType === 'readd_blocked' && row.ratingKey === 'requester-movie'
    )).toHaveLength(1);
  });

  it('mass-blocks a large cleanup when the hand-off is disabled', async () => {
    const ids = Array.from({ length: 10 }, (_, index) => `owned-${index + 1}`);
    setMaintainerrManagedItems({ '10': ids });
    const remote = mockMaintainerr({ movieMembers: ids });
    setMaintainerrConfig({
      url: 'http://maintainerr:6246', movieCollectionId: 10,
      showCollectionId: 20, watchAgeDays: 180, enabled: false,
    });

    const preview = await previewMaintainerr();
    expect(preview).toMatchObject({ massBlocked: true, totalChanges: 10 });
    expect(preview.collections.find((row) => row.id === 10)).toMatchObject({
      selected: false, remove: 10,
    });
    expect((await syncMaintainerr()).message).toContain('require approval');
    expect(remote.writes).toEqual([]);

    await approveDisplayedPlan();
    expect((await syncMaintainerr()).result).toBe(10);
    expect([...remote.members.get(10)!]).toEqual([]);
    expect(getMaintainerrManagedItems()).toEqual({});
  });

  it('requires both re-add and mass-plan approval when both safeguards apply', async () => {
    const ids = bulkRequesterReleases(10);
    setMaintainerrManagedItems({ '10': [ids[0]] });
    const remote = mockMaintainerr();

    const initial = await previewMaintainerr();
    expect(initial).toMatchObject({ massBlocked: false, totalChanges: 9 });
    expect(initial.items).toEqual(expect.arrayContaining([
      expect.objectContaining({ ratingKey: ids[0], status: 'readd_blocked' }),
    ]));

    const readdApproved = await approveCurrentMaintainerrReadd(10, ids[0]);
    expect(readdApproved).toMatchObject({
      massBlocked: true, massApproved: false, totalChanges: 10,
    });
    expect((await syncMaintainerr()).message).toContain('require approval');
    expect(remote.writes).toEqual([]);

    await approveDisplayedPlan();
    expect((await syncMaintainerr()).result).toBe(10);
    expect([...remote.members.get(10)!].sort()).toEqual(ids.sort());
  });

  it('explains keep, recent watch, missing and foreign manual members', async () => {
    requesterReleasedMedia();
    addKeep('protector', 'requester-movie');
    upsertWatchBatch([{
      plexUserId: 'viewer', ratingKey: 'requester-show', plays: 1,
      lastWatched: BASE - 10 * 86400,
    }]);
    const remote = mockMaintainerr({ movieMembers: ['foreign'] });
    fakeBackend.itemExists = async (ratingKey) => ratingKey !== 'requester-show';

    const preview = await previewMaintainerr();

    expect(preview.items).toEqual(expect.arrayContaining([
      expect.objectContaining({ ratingKey: 'requester-movie', status: 'blocked_keep' }),
      expect.objectContaining({ ratingKey: 'requester-show', status: 'missing' }),
      expect.objectContaining({ ratingKey: 'foreign', status: 'manual' }),
    ]));
    expect(remote.writes).toEqual([]);
  });

  it('keeps foreign manual members unchanged when watch data is not ready', async () => {
    requesterReleasedMedia();
    const remote = mockMaintainerr({ movieMembers: ['requester-movie'] });
    writeSetting('watch_source_fingerprint', 'different-source');

    const preview = await previewMaintainerr();

    expect(preview.items).toEqual(expect.arrayContaining([
      expect.objectContaining({
        ratingKey: 'requester-movie', status: 'manual', reason: 'existing_foreign_member',
      }),
    ]));
    expect(remote.writes).toEqual([]);
  });

  it('keeps a missing foreign manual member marked as untouched', async () => {
    requesterReleasedMedia();
    const remote = mockMaintainerr({ movieMembers: ['requester-movie'] });
    fakeBackend.itemExists = async (ratingKey) => ratingKey !== 'requester-movie';

    const preview = await previewMaintainerr();

    expect(preview.items).toEqual(expect.arrayContaining([
      expect.objectContaining({
        ratingKey: 'requester-movie', status: 'manual', reason: 'existing_foreign_member',
      }),
    ]));
    expect(preview.collections.find((row) => row.id === 10)?.remove).toBe(0);
    expect(remote.writes).toEqual([]);
  });

  it('clears stale ownership after a full scan confirms a handled movie is gone', async () => {
    requesterReleasedMedia();
    setMaintainerrManagedItems({ '10': ['requester-movie'] });
    tombstoneStale(BASE + 1);
    const remote = mockMaintainerr();

    const preview = await previewMaintainerr();
    expect(preview.items.some((item) => item.ratingKey === 'requester-movie')).toBe(false);
    expect(preview.summary.manual).toBe(0);

    const result = await syncMaintainerr();

    expect(result.result).toBe(0);
    expect(remote.writes).toEqual([]);
    expect(getMaintainerrManagedItems()).toEqual({ '10': [], '20': [] });
  });

  it('previews an inventory failure as paused without planning removals', async () => {
    requesterReleasedMedia();
    const remote = mockMaintainerr({ movieMembers: ['requester-movie'] });
    setMaintainerrManagedItems({ '10': ['requester-movie'] });
    fakeBackend.itemExists = async () => { throw new Error('offline'); };

    const preview = await previewMaintainerr();

    expect(preview).toMatchObject({ paused: true, pauseReason: 'inventory_unavailable' });
    expect(preview.collections.find((row) => row.id === 10)?.remove).toBe(0);
    expect(preview.items).toEqual(expect.arrayContaining([
      expect.objectContaining({ ratingKey: 'requester-movie', status: 'paused' }),
    ]));
    expect(remote.writes).toEqual([]);
    expect(getMaintainerrManagedItems()).toEqual({ '10': ['requester-movie'] });
  });

  it('previews a managed recent title as removal with its reason', async () => {
    requesterReleasedMedia();
    const remote = mockMaintainerr({ movieMembers: ['requester-movie'] });
    setMaintainerrManagedItems({ '10': ['requester-movie'] });
    upsertWatchBatch([{
      plexUserId: 'viewer', ratingKey: 'requester-movie', plays: 1,
      lastWatched: BASE - 10 * 86400,
    }]);

    const preview = await previewMaintainerr();

    expect(preview.items).toEqual(expect.arrayContaining([
      expect.objectContaining({
        ratingKey: 'requester-movie', status: 'remove', reason: 'watched_too_recently',
      }),
    ]));
    expect(preview.collections.find((row) => row.id === 10)?.remove).toBe(1);
    expect(remote.writes).toEqual([]);
  });

  it('previews removal from a collection that is no longer selected', async () => {
    requesterReleasedMedia();
    const remote = mockMaintainerr();
    await syncMaintainerr();
    remote.writes.length = 0;
    setMaintainerrConfig({
      url: 'http://maintainerr:6246', movieCollectionId: null,
      showCollectionId: 20, watchAgeDays: 180, enabled: true,
    });

    const preview = await previewMaintainerr();

    expect(preview.collections.find((row) => row.id === 10)).toMatchObject({
      selected: false, remove: 1,
    });
    expect(preview.items).toEqual(expect.arrayContaining([
      expect.objectContaining({
        ratingKey: 'requester-movie', collectionId: 10,
        status: 'remove', reason: 'outside_selected_library',
      }),
    ]));
    expect(remote.writes).toEqual([]);
  });

  it('adds direct requester OK-to-delete marks without requiring a campaign', async () => {
    requesterReleasedMedia();
    const { members } = mockMaintainerr();

    const result = await syncMaintainerr();

    expect([...members.get(10)!]).toEqual(['requester-movie']);
    expect([...members.get(20)!]).toEqual(['requester-show']);
    expect(result).toMatchObject({ result: 2 });
    expect(result.message).toContain('2 requester release(s)');
    expect(result.message).toContain('0 closed-campaign release(s)');
  });

  it('does not add releases that disappeared since the last full library scan', async () => {
    requesterReleasedMedia();
    fakeBackend.itemExists = async (ratingKey) => ratingKey !== 'requester-movie';
    const { members } = mockMaintainerr();

    const result = await syncMaintainerr();

    expect([...members.get(10)!]).toEqual([]);
    expect([...members.get(20)!]).toEqual(['requester-show']);
    expect(result.message).toContain('1 no longer on media server');
  });

  it('freezes owned memberships when live inventory cannot be read safely', async () => {
    requesterReleasedMedia();
    const remote = mockMaintainerr();
    await syncMaintainerr();
    expect([...remote.members.get(10)!]).toEqual(['requester-movie']);
    fakeBackend.itemExists = async () => { throw new Error('server unavailable'); };

    const result = await syncMaintainerr();

    expect([...remote.members.get(10)!]).toEqual(['requester-movie']);
    expect([...remote.members.get(20)!]).toEqual(['requester-show']);
    expect(result.message).toContain('existing memberships left unchanged');
    expect(getMaintainerrManagedItems()).toEqual({
      '10': ['requester-movie'],
      '20': ['requester-show'],
    });
    await syncMaintainerr();
    expect(recentMaintainerrHistory().filter((row) => row.eventType === 'paused'))
      .toHaveLength(1);
  });

  it('includes never-watched and stale titles but excludes recently watched titles', async () => {
    requesterReleasedMedia();
    upsertWatchBatch([
      {
        plexUserId: 'viewer-a',
        ratingKey: 'requester-movie',
        plays: 1,
        lastWatched: BASE - 200 * 86400,
      },
      {
        plexUserId: 'viewer-b',
        ratingKey: 'requester-show',
        plays: 1,
        lastWatched: BASE - 30 * 86400,
      },
    ]);
    const { members } = mockMaintainerr();

    const result = await syncMaintainerr();

    expect([...members.get(10)!]).toEqual(['requester-movie']);
    expect([...members.get(20)!]).toEqual([]);
    expect(result.message).toContain('1 watched within 180 day(s)');
  });

  it('uses the newest watch across all users', async () => {
    requesterReleasedMedia();
    upsertWatchBatch([
      {
        plexUserId: 'old-viewer',
        ratingKey: 'requester-movie',
        plays: 1,
        lastWatched: BASE - 300 * 86400,
      },
      {
        plexUserId: 'recent-viewer',
        ratingKey: 'requester-movie',
        plays: 1,
        lastWatched: BASE - 10 * 86400,
      },
    ]);
    const { members } = mockMaintainerr();

    await syncMaintainerr();

    expect([...members.get(10)!]).toEqual([]);
    expect([...members.get(20)!]).toEqual(['requester-show']);
  });

  it('applies the live keep veto to direct requester releases', async () => {
    requesterReleasedMedia();
    addKeep('protector', 'requester-movie');
    const { members } = mockMaintainerr();

    const result = await syncMaintainerr();

    expect([...members.get(10)!]).toEqual([]);
    expect([...members.get(20)!]).toEqual(['requester-show']);
    expect(result.message).toContain('1 requester release(s)');
  });

  it('deduplicates a title released by requester and closed campaign', async () => {
    releasedMedia();
    addDelete('requester', 'movie-1');
    const { members } = mockMaintainerr();

    const result = await syncMaintainerr();

    expect([...members.get(10)!]).toEqual(['movie-1']);
    expect(result.message).toContain('1 requester release(s)');
    expect(result.message).toContain('2 closed-campaign release(s)');
  });

  it('removes Keeparr-owned membership first after a later keep', async () => {
    releasedMedia();
    const remote = mockMaintainerr();
    await syncMaintainerr();
    remote.writes.length = 0;

    addKeep('protector', 'movie-1');
    await syncMaintainerr();

    expect([...remote.members.get(10)!]).toEqual([]);
    expect([...remote.members.get(20)!]).toEqual(['show-1']);
    expect(remote.writes).toHaveLength(1);
    expect(remote.writes[0]).toMatchObject({ path: '/api/collections/remove' });
    expect(recentMaintainerrHistory()).toEqual(expect.arrayContaining([
      expect.objectContaining({
        eventType: 'membership_removed', ratingKey: 'movie-1',
        action: 'remove', reason: 'global_keep',
      }),
    ]));
  });

  it('removes Keeparr-owned memberships when the hand-off is disabled', async () => {
    releasedMedia();
    const remote = mockMaintainerr();
    await syncMaintainerr();
    remote.writes.length = 0;
    setMaintainerrConfig({
      url: 'http://maintainerr:6246',
      movieCollectionId: 10,
      showCollectionId: 20,
      watchAgeDays: 180,
      enabled: false,
    });

    await syncMaintainerr();
    expect([...remote.members.get(10)!]).toEqual([]);
    expect([...remote.members.get(20)!]).toEqual([]);
    expect(remote.writes.map((write) => write.path)).toEqual([
      '/api/collections/remove',
      '/api/collections/remove',
    ]);
    expect(getMaintainerrManagedItems()).toEqual({});
  });

  it('never claims or removes a member that was already present manually', async () => {
    releasedMedia();
    const remote = mockMaintainerr({ movieMembers: ['movie-1'] });
    await syncMaintainerr();
    expect(getMaintainerrManagedItems()['10']).toEqual([]);

    addKeep('protector', 'movie-1');
    await syncMaintainerr();
    expect([...remote.members.get(10)!]).toEqual(['movie-1']);
    expect(remote.writes.some((write) => write.path.endsWith('/remove'))).toBe(false);
  });

  it('withdraws Keeparr-owned memberships when watch data is not ready', async () => {
    requesterReleasedMedia();
    const remote = mockMaintainerr();
    await syncMaintainerr();
    expect([...remote.members.get(10)!]).toEqual(['requester-movie']);
    expect([...remote.members.get(20)!]).toEqual(['requester-show']);
    writeSetting('watch_source_fingerprint', 'stale-source');

    const result = await syncMaintainerr();

    expect([...remote.members.get(10)!]).toEqual([]);
    expect([...remote.members.get(20)!]).toEqual([]);
    expect(result.message).toContain('watch data not ready');
    expect(getMaintainerrManagedItems()).toEqual({ '10': [], '20': [] });
  });

  it('keeps using the last trusted watch cache while its refresh is running', async () => {
    requesterReleasedMedia();
    const remote = mockMaintainerr();
    await syncMaintainerr();
    remote.writes.length = 0;
    setJobState('watch', { lastStatus: 'running' });

    const result = await syncMaintainerr();

    expect([...remote.members.get(10)!]).toEqual(['requester-movie']);
    expect([...remote.members.get(20)!]).toEqual(['requester-show']);
    expect(remote.writes).toEqual([]);
    expect(result.message).not.toContain('watch data not ready');
  });

  it('allows Maintainerr to own the configured collection action', async () => {
    releasedMedia();
    const destructive = collections.map((row) =>
      row.id === 10 ? { ...row, arrAction: 0 } : row
    );
    const { members, writes } = mockMaintainerr({ rows: destructive });

    await expect(syncMaintainerr()).resolves.toMatchObject({ result: 2 });
    expect([...members.get(10)!]).toEqual(['movie-1']);
    expect(writes.every((write) => write.path.endsWith('/add'))).toBe(true);
  });

  it('allows Maintainerr to expose its collection on the media server', async () => {
    releasedMedia();
    const visible = collections.map((row) =>
      row.id === 10 ? { ...row, keepInMaintainerrOnly: false } : row
    );
    const { members } = mockMaintainerr({ rows: visible });
    await expect(syncMaintainerr()).resolves.toMatchObject({ result: 2 });
    expect([...members.get(10)!]).toEqual(['movie-1']);
  });

  it('blocks arr-tag side effects', async () => {
    releasedMedia();
    const tagged = collections.map((row) =>
      row.id === 10 ? { ...row, tagInArr: true } : row
    );
    const { writes } = mockMaintainerr({ rows: tagged });
    await expect(syncMaintainerr()).rejects.toThrow('sync blocked');
    expect(writes).toEqual([]);
  });

  it('fails closed before writing when a membership response is invalid', async () => {
    releasedMedia();
    const { writes } = mockMaintainerr({ invalidMembers: true });
    await expect(syncMaintainerr()).rejects.toThrow('invalid members');
    expect(writes).toEqual([]);
  });

  it('rejects using the same collection for movies and shows', async () => {
    expect(() => setMaintainerrConfig({
      url: 'http://maintainerr:6246',
      movieCollectionId: 10,
      showCollectionId: 10,
      watchAgeDays: 180,
      enabled: true,
    })).toThrow('unique positive IDs');
    const { writes } = mockMaintainerr();
    expect(writes).toEqual([]);
  });

  it('routes a third kids library only to its selected collection and preserves Keeps', async () => {
    requesterReleasedMedia();
    const kids = { ratingKey: 'kids-show', sectionId: 'kids', libraryKind: 'show' as const,
      title: 'Kids show', year: 2024, thumb: null, sizeBytes: GB, addedAt: 1,
      guidTmdb: null, guidTvdb: '42' };
    upsertMediaBatch([kids]);
    addDelete('requester', kids.ratingKey);
    const listSections = fakeBackend.listSections;
    const listItems = fakeBackend.listSectionItems;
    fakeBackend.listSections = async () => [...await listSections(), { id: 'kids', title: 'Kids', kind: 'show', paths: [] }];
    fakeBackend.listSectionItems = async (section, kind) => section === 'kids'
      ? [{ ...kids, guidImdb: null }] : listItems(section, kind);
    setMaintainerrConfig({ ...getMaintainerrConfig(), showCollectionIds: [20, 30] });
    const remote = mockMaintainerr({ rows: [...collections, { ...collections[1], id: 30, title: 'Kids', libraryId: 'kids' }] });
    remote.members.set(30, new Set());
    const preview = await previewMaintainerr();
    expect(preview.items).toContainEqual(expect.objectContaining({ ratingKey: kids.ratingKey, collectionId: 30, status: 'add' }));
    expect(remote.writes).toEqual([]);
    await syncMaintainerr();
    expect(remote.members.get(30)).toEqual(new Set([kids.ratingKey]));
    addKeep('protector', kids.ratingKey);
    await syncMaintainerr();
    expect(remote.members.get(30)?.size).toBe(0);
    expect(remote.members.get(20)).toEqual(new Set(['requester-show']));
    removeDelete('requester', kids.ratingKey);
    replaceArrItems([{
      ratingKey: kids.ratingKey, source: 'sonarr', instanceId: 'sonarr', instanceName: 'Sonarr',
      arrId: 42, monitored: true, status: 'continuing', quality: null, qualityKind: 'profile',
      rootFolder: null, arrSizeBytes: GB, tags: [],
    }]);
    expect((await archiveDashboard()).targets.some((target) => target.ratingKey === kids.ratingKey)).toBe(false);
  });

  it('rejects multiple targets for the same library before writing memberships', async () => {
    requesterReleasedMedia();
    setMaintainerrConfig({ ...getMaintainerrConfig(), showCollectionIds: [20, 30] });
    const remote = mockMaintainerr({ rows: [...collections, { ...collections[1], id: 30 }] });
    await expect(syncMaintainerr()).rejects.toThrow('one Maintainerr collection per media library');
    expect(remote.writes).toEqual([]);
  });

  it('blocks a Maintainerr URL change while remote memberships are owned', () => {
    setMaintainerrManagedItems({ '10': ['movie-1'] });
    expect(() => setMaintainerrConfig({
        url: 'http://another-maintainerr:6246',
        movieCollectionId: 10,
        showCollectionId: 20,
        watchAgeDays: 180,
        enabled: true,
      })
    ).toThrow('Disable the Maintainerr hand-off');
    expect(getMaintainerrManagedItems()).toEqual({ '10': ['movie-1'] });
  });
});