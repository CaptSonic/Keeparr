import { createHash, randomUUID } from 'node:crypto';
import {
  buildPlaceholderPlans,
  cleanupStaging,
  publishPlaceholders,
  stagePlaceholders,
  validatePlaceholderConfig,
  type PlaceholderPlan,
} from './archive-files';
import {
  deleteSonarrEpisodeFiles,
  getSonarrEpisodes,
  getSonarrEpisodeFiles,
  getSonarrQueue,
  getSonarrSeries,
  listSonarrSeries,
  setSonarrEpisodesMonitored,
  updateSonarrSeries,
  type SonarrEpisode,
  type SonarrEpisodeFile,
  type SonarrSeries,
} from './arr';
import {
  claimArchiveRun,
  createArchiveRun,
  finishArchiveRun,
  getArchiveRun,
  getArchiveTarget,
  automaticArchiveTargets,
  listArchiveEpisodes,
  listArchiveTargets,
  logEvent,
  recentArchiveRuns,
  recordArchiveProgress,
  replacePreparedArchiveEpisodes,
  setArchiveEpisodesStatus,
} from './queries';
import {
  getArchivePlaceholderConfig,
  getMaintainerrConfig,
  getMediaServerType,
  getPlexBaseUrl,
  getServerToken,
  getSiloProtection,
  getSonarrInstances,
  type ArrInstance,
} from './settings';
import { refreshPlexSection } from './plex';
import { listMaintainerrCollections } from './maintainerr';
import { getReclaimSignalReadiness } from './reclaim-readiness';
import { activePlaybackTitles } from './watch-source';
import { siloPlaybackProtection } from './silo';

export type ArchiveBlockReason =
  | 'not_found'
  | 'not_series'
  | 'keep_veto'
  | 'mode_not_supported'
  | 'sonarr_not_configured'
  | 'sonarr_unavailable'
  | 'sonarr_match_missing'
  | 'sonarr_match_ambiguous'
  | 'active_downloads'
  | 'active_playback'
  | 'silo_active_playback'
  | 'silo_recent_playback'
  | 'silo_unverifiable'
  | 'no_episode_files'
  | 'placeholder_unavailable'
  | 'stale_preview'
  | 'archive_conflict'
  | 'delete_outcome_unknown'
  | 'already_executed';

export interface ArchivePreview {
  ready: boolean;
  reason?: ArchiveBlockReason;
  ratingKey: string;
  title: string;
  instanceId?: string;
  instanceName?: string;
  seriesId?: number;
  releaseMode?: string;
  fileCount: number;
  totalBytes: number;
  episodeFileIds: number[];
  episodeIds: number[];
  allEpisodeIds: number[];
  episodeFileEpisodeMap: { episodeId: number; episodeFileId: number }[];
  seasonNumbers: number[];
  activeDownloads: number;
  planHash?: string;
  runId?: string;
}

const splitIds = (value: string | null) =>
  new Set(
    (value ?? '')
      .split(',')
      .map((id) => id.trim().toLowerCase())
      .filter(Boolean)
  );

function matches(series: SonarrSeries, tvdb: Set<string>, imdb: Set<string>): boolean {
  return (
    (series.tvdbId != null && tvdb.has(String(series.tvdbId))) ||
    (!!series.imdbId && imdb.has(series.imdbId.toLowerCase()))
  );
}

async function resolveUniqueTarget(
  guidTvdb: string | null,
  guidImdb: string | null,
  preferredInstanceId?: string | null,
  preferredSeriesId?: number | null
): Promise<{ inst: ArrInstance; series: SonarrSeries } | ArchiveBlockReason> {
  const instances = getSonarrInstances();
  if (instances.length === 0) return 'sonarr_not_configured';
  const tvdb = splitIds(guidTvdb);
  const imdb = splitIds(guidImdb);
  if (tvdb.size === 0 && imdb.size === 0) return 'sonarr_match_missing';

  if (preferredInstanceId && preferredSeriesId != null) {
    const preferredInstance = instances.find(
      (instance) => instance.id === preferredInstanceId
    );
    if (preferredInstance) {
      let preferredSeries: SonarrSeries;
      try {
        preferredSeries = await getSonarrSeries(preferredInstance, preferredSeriesId);
      } catch {
        return 'sonarr_unavailable';
      }
      if (matches(preferredSeries, tvdb, imdb)) {
        return { inst: preferredInstance, series: preferredSeries };
      }
    }
  }

  let lists: SonarrSeries[][];
  try {
    lists = await Promise.all(instances.map(listSonarrSeries));
  } catch {
    return 'sonarr_unavailable';
  }
  const found: { inst: ArrInstance; series: SonarrSeries }[] = [];
  lists.forEach((series, index) => {
    for (const item of series) {
      if (matches(item, tvdb, imdb)) found.push({ inst: instances[index], series: item });
    }
  });
  if (found.length === 0) return 'sonarr_match_missing';
  if (found.length !== 1) return 'sonarr_match_ambiguous';
  return found[0];
}

function hashPlan(
  instanceId: string,
  seriesId: number,
  files: SonarrEpisodeFile[],
  episodes: SonarrEpisode[],
  seasons: number[]
): string {
  const fileIds = new Set(files.map((file) => file.id));
  return createHash('sha256')
    .update(
      JSON.stringify({
        instanceId,
        seriesId,
        episodeFileIds: files.map((file) => file.id).sort((a, b) => a - b),
        episodeIds: episodes.map((episode) => episode.id).sort((a, b) => a - b),
        episodeFileEpisodeMap: episodes
          .filter(
            (episode) =>
              episode.episodeFileId != null && fileIds.has(episode.episodeFileId)
          )
          .map((episode) => ({
            episodeId: episode.id,
            episodeFileId: episode.episodeFileId!,
          }))
          .sort(
            (a, b) => a.episodeFileId - b.episodeFileId || a.episodeId - b.episodeId
          ),
        seasonNumbers: [...seasons].sort((a, b) => a - b),
      })
    )
    .digest('hex');
}

function episodePlan(files: SonarrEpisodeFile[], episodes: SonarrEpisode[]) {
  const fileIds = new Set(files.map((file) => file.id));
  const mappings = episodes
    .filter(
      (episode) => episode.episodeFileId != null && fileIds.has(episode.episodeFileId)
    )
    .map((episode) => ({
      episodeId: episode.id,
      episodeFileId: episode.episodeFileId!,
    }))
    .sort((a, b) => a.episodeFileId - b.episodeFileId || a.episodeId - b.episodeId);
  const mappedFileIds = new Set(mappings.map((mapping) => mapping.episodeFileId));
  return {
    mappings,
    episodeIds: [...new Set(mappings.map((mapping) => mapping.episodeId))].sort(
      (a, b) => a - b
    ),
    complete: files.every((file) => mappedFileIds.has(file.id)),
  };
}

function blocked(
  ratingKey: string,
  title: string,
  reason: ArchiveBlockReason
): ArchivePreview {
  return {
    ready: false,
    reason,
    ratingKey,
    title,
    fileCount: 0,
    totalBytes: 0,
    episodeFileIds: [],
    episodeIds: [],
    allEpisodeIds: [],
    episodeFileEpisodeMap: [],
    seasonNumbers: [],
    activeDownloads: 0,
  };
}

async function currentArchiveTargets(includeObserving = false) {
  const targets = new Map(listArchiveTargets().map((target) => [target.ratingKey, target]));
  const config = getMaintainerrConfig();
  if (config.enabled && config.url && config.showCollectionIds.length > 0 && getReclaimSignalReadiness().watch) {
    const activeTitles = await activePlaybackTitles();
    const collections = await listMaintainerrCollections(config.url);
    const selected = collections.filter((collection) => config.showCollectionIds.includes(collection.id) && collection.type === 'show');
    for (const collection of selected) {
      for (const target of automaticArchiveTargets(
        Math.floor(Date.now() / 1000), config.automaticRules, collection.libraryId, includeObserving,
        config.watchAgeDays
      )) {
        if (activeTitles.has(target.ratingKey)) continue;
        if (!targets.has(target.ratingKey)) targets.set(target.ratingKey, target);
      }
    }
  }
  return [...targets.values()];
}

async function currentArchiveTarget(ratingKey: string) {
  return getArchiveTarget(ratingKey) ??
    (await currentArchiveTargets()).find((target) => target.ratingKey === ratingKey) ?? null;
}

type PlaybackBlock = 'active_playback' | 'silo_active_playback' | 'silo_recent_playback' | 'silo_unverifiable';
class ArchivePlaybackBlocked extends Error {
  constructor(readonly reason: PlaybackBlock) { super(reason); }
}

async function archivePlaybackBlock(ratingKey: string, recheckSince?: number): Promise<PlaybackBlock | null> {
  const config = getSiloProtection();
  if (!config.enabled) return null;
  const { watchAgeDays, automaticRules } = getMaintainerrConfig();
  const cutoff = Math.floor(Date.now() / 1000) - Math.max(watchAgeDays,
    automaticRules.show.globalDays, automaticRules.show.requesterDays) * 86400;
  try {
    if (getMediaServerType() !== 'plex') return 'silo_unverifiable';
    const [plex, silo] = await Promise.all([activePlaybackTitles(), siloPlaybackProtection(Math.max(cutoff, recheckSince ?? cutoff))]);
    if (JSON.stringify(config) !== JSON.stringify(getSiloProtection())) return 'silo_unverifiable';
    if (silo.active.has(ratingKey)) return 'silo_active_playback';
    if (plex.has(ratingKey)) return 'active_playback';
    if ((silo.latest.get(ratingKey) ?? 0) > cutoff) return 'silo_recent_playback';
    if (!silo.identifiable.has(ratingKey)) return 'silo_unverifiable';
    return null;
  } catch {
    return 'silo_unverifiable';
  }
}

export async function archiveDashboard() {
  return {
    targets: await currentArchiveTargets(true),
    runs: recentArchiveRuns(50),
    episodes: listArchiveEpisodes({ statuses: ['archived', 'restoring', 'failed'] }),
  };
}

const archiveInstanceFingerprint = (url: string) => createHash('sha256').update(url).digest('hex');

type MonitoringSnapshot = {
  monitored?: boolean;
  monitorNewItems?: string;
  seasons?: { seasonNumber: number; monitored?: boolean }[];
  episodes: { id: number; monitored?: boolean }[];
};

export type ArchiveInspection = {
  ok: false;
  reason: 'not_found' | 'not_reviewable' | 'archive_identity_unverified' | 'sonarr_unavailable';
} | {
  ok: true;
  checkedAt: number;
  runStatus: 'executing' | 'needs_review';
  listedFileIds: number[];
  unlistedFileIds: number[];
  otherFileCount: number;
  monitoring: 'matches_original' | 'differs' | 'unknown';
};

/** Observes Sonarr's inventory, not the physical disk or the outcome of an earlier request. */
export async function inspectArchiveRun(id: string): Promise<ArchiveInspection> {
  const run = getArchiveRun(id);
  if (!run) return { ok: false, reason: 'not_found' };
  if (run.status !== 'needs_review' && run.status !== 'executing') return { ok: false, reason: 'not_reviewable' };
  const record = run.result as { target?: { fingerprint: string; tvdbId?: number; imdbId?: string };
    fileIds?: number[]; monitoringSnapshot?: MonitoringSnapshot } | null;
  const target = record?.target;
  const inst = getSonarrInstances().find((item) => item.id === run.instanceId);
  const isId = (value: number) => Number.isSafeInteger(value) && value > 0;
  if (!inst?.url || !inst.apiKey || !run.arrId || !isId(run.arrId) || !target ||
      target.fingerprint !== archiveInstanceFingerprint(inst.url) ||
      (!target.tvdbId && !target.imdbId) || !Array.isArray(record.fileIds) || !record.fileIds.length ||
      !record.fileIds.every(isId) || new Set(record.fileIds).size !== record.fileIds.length) {
    return { ok: false, reason: 'archive_identity_unverified' };
  }
  try {
    const [series, files, episodes] = await Promise.all([
      getSonarrSeries(inst, run.arrId), getSonarrEpisodeFiles(inst, run.arrId), getSonarrEpisodes(inst, run.arrId),
    ]);
    const currentRun = getArchiveRun(id);
    const currentInstance = getSonarrInstances().find((item) => item.id === inst.id);
    if (series?.id !== run.arrId || (target.tvdbId && series.tvdbId !== target.tvdbId) ||
        (target.imdbId && series.imdbId !== target.imdbId) || currentInstance?.url !== inst.url ||
        currentInstance?.apiKey !== inst.apiKey || currentRun?.status !== run.status ||
        JSON.stringify(currentRun.result) !== JSON.stringify(record)) return { ok: false, reason: 'archive_identity_unverified' };
    const validRows = (rows: { id: number; seriesId?: number }[]) => Array.isArray(rows) &&
      rows.every((row) => row && isId(row.id) && (row.seriesId == null || row.seriesId === run.arrId)) &&
      new Set(rows.map((row) => row.id)).size === rows.length;
    if (!validRows(files) || !validRows(episodes)) return { ok: false, reason: 'sonarr_unavailable' };
    const expected = new Set(record.fileIds);
    const listed = new Set(files.map((file) => file.id));
    const snapshot = record.monitoringSnapshot;
    const flags = <T>(rows: T[], key: (row: T) => number, flag: (row: T) => boolean | undefined) =>
      rows.map((row) => [key(row), flag(row)] as const).sort(([a], [b]) => a - b);
    let monitoring: 'matches_original' | 'differs' | 'unknown' = 'unknown';
    if (snapshot && typeof snapshot.monitored === 'boolean' && typeof series.monitored === 'boolean' &&
        typeof snapshot.monitorNewItems === 'string' && typeof series.monitorNewItems === 'string' &&
        Array.isArray(snapshot.seasons) && Array.isArray(series.seasons) && Array.isArray(snapshot.episodes) &&
        [...snapshot.seasons, ...series.seasons, ...snapshot.episodes, ...episodes].every((row) => typeof row?.monitored === 'boolean')) {
      monitoring = snapshot.monitored === series.monitored && snapshot.monitorNewItems === series.monitorNewItems &&
        JSON.stringify(flags(snapshot.seasons, (row) => row.seasonNumber, (row) => row.monitored)) ===
        JSON.stringify(flags(series.seasons, (row) => row.seasonNumber, (row) => row.monitored)) &&
        JSON.stringify(flags(snapshot.episodes, (row) => row.id, (row) => row.monitored)) ===
        JSON.stringify(flags(episodes, (row) => row.id, (row) => row.monitored)) ? 'matches_original' : 'differs';
    }
    return { ok: true, checkedAt: Math.floor(Date.now() / 1000), runStatus: run.status,
      listedFileIds: [...expected].filter((file) => listed.has(file)),
      unlistedFileIds: [...expected].filter((file) => !listed.has(file)),
      otherFileCount: files.filter((file) => !expected.has(file.id)).length, monitoring };
  } catch {
    return { ok: false, reason: 'sonarr_unavailable' };
  }
}

export async function previewArchive(
  ratingKey: string,
  requestedBy: string
): Promise<ArchivePreview> {
  const target = await currentArchiveTarget(ratingKey);
  if (!target) return blocked(ratingKey, '', 'not_found');
  if (target.libraryKind !== 'show') return blocked(ratingKey, target.title, 'not_series');
  if (target.keptByAnyone) return blocked(ratingKey, target.title, 'keep_veto');
  if (target.effectiveMode !== 'archive_existing') {
    return blocked(ratingKey, target.title, 'mode_not_supported');
  }
  const playbackBlock = await archivePlaybackBlock(ratingKey);
  if (playbackBlock) return blocked(ratingKey, target.title, playbackBlock);

  const resolved = await resolveUniqueTarget(
    target.guidTvdb,
    target.guidImdb,
    target.instanceId,
    target.arrId
  );
  if (typeof resolved === 'string') return blocked(ratingKey, target.title, resolved);

  let series: SonarrSeries;
  let files: SonarrEpisodeFile[];
  let episodes: SonarrEpisode[];
  let activeDownloads: number;
  try {
    const [freshSeries, freshFiles, freshEpisodes, queue] = await Promise.all([
      getSonarrSeries(resolved.inst, resolved.series.id),
      getSonarrEpisodeFiles(resolved.inst, resolved.series.id),
      getSonarrEpisodes(resolved.inst, resolved.series.id),
      getSonarrQueue(resolved.inst, resolved.series.id),
    ]);
    series = freshSeries;
    files = freshFiles;
    episodes = freshEpisodes;
    activeDownloads = queue.length;
  } catch {
    return blocked(ratingKey, target.title, 'sonarr_unavailable');
  }
  if (activeDownloads > 0) {
    return { ...blocked(ratingKey, target.title, 'active_downloads'), activeDownloads };
  }
  if (files.length === 0) return blocked(ratingKey, target.title, 'no_episode_files');
  const plannedEpisodes = episodePlan(files, episodes);
  if (!plannedEpisodes.complete) {
    return blocked(ratingKey, target.title, 'sonarr_unavailable');
  }
  const placeholderConfig = getArchivePlaceholderConfig();
  if (placeholderConfig.enabled) {
    try {
      validatePlaceholderConfig(placeholderConfig);
      buildPlaceholderPlans({
        config: placeholderConfig,
        runId: 'preview',
        series,
        files,
        episodes,
      });
    } catch {
      return blocked(ratingKey, target.title, 'placeholder_unavailable');
    }
  }

  const seasonNumbers = [
    ...new Set((series.seasons ?? []).map((season) => season.seasonNumber)),
  ].sort((a, b) => a - b);
  const planHash = hashPlan(
    resolved.inst.id,
    series.id,
    files,
    episodes,
    seasonNumbers
  );
  const runId = randomUUID();
  const preview: ArchivePreview = {
    ready: true,
    ratingKey,
    title: target.title,
    instanceId: resolved.inst.id,
    instanceName: resolved.inst.name || resolved.inst.url,
    seriesId: series.id,
    releaseMode: target.effectiveMode,
    fileCount: files.length,
    totalBytes: files.reduce((sum, file) => sum + (file.size ?? 0), 0),
    episodeFileIds: files.map((file) => file.id).sort((a, b) => a - b),
    episodeIds: plannedEpisodes.episodeIds,
    allEpisodeIds: episodes.map((episode) => episode.id).sort((a, b) => a - b),
    episodeFileEpisodeMap: plannedEpisodes.mappings,
    seasonNumbers,
    activeDownloads: 0,
    planHash,
    runId,
  };
  createArchiveRun({
    id: runId,
    ratingKey,
    requestedBy,
    releaseMode: target.effectiveMode,
    status: 'previewed',
    instanceId: resolved.inst.id,
    arrId: series.id,
    planHash,
    preview,
  });
  logEvent(
    'info',
    'archive',
    `Previewed ${target.title}: ${files.length} Sonarr episode files.`
  );
  return preview;
}

export async function executeArchive(runId: string, requestedBy: string) {
  const run = getArchiveRun(runId);
  if (!run) return { ok: false, reason: 'not_found' as ArchiveBlockReason };
  if (run.status !== 'previewed') {
    return { ok: false, reason: 'already_executed' as ArchiveBlockReason };
  }
  if (!claimArchiveRun(runId)) {
    return { ok: false, reason: 'archive_conflict' as ArchiveBlockReason };
  }

  const preflight = await (async () => {
    const target = await currentArchiveTarget(run.ratingKey);
    const resolved = target && !target.keptByAnyone && target.effectiveMode === 'archive_existing'
      ? await resolveUniqueTarget(target.guidTvdb, target.guidImdb, target.instanceId, target.arrId)
      : null;
    return { target, resolved, placeholderConfig: getArchivePlaceholderConfig(), siloConfig: getSiloProtection() };
  })().catch((error: unknown) => {
    finishArchiveRun(runId, 'failed', { reason: 'sonarr_unavailable', message: String(error) });
    return null;
  });
  if (!preflight) return { ok: false, reason: 'sonarr_unavailable' as const };
  const { target, resolved, placeholderConfig, siloConfig } = preflight;
  if (!target || target.keptByAnyone || target.effectiveMode !== 'archive_existing') {
    const reason: ArchiveBlockReason = target?.keptByAnyone ? 'keep_veto' : 'stale_preview';
    finishArchiveRun(runId, 'blocked', { reason, requestedBy });
    return { ok: false, reason };
  }

  if (
    !resolved ||
    typeof resolved === 'string' ||
    resolved.inst.id !== run.instanceId ||
    resolved.series.id !== run.arrId
  ) {
    const reason: ArchiveBlockReason =
      typeof resolved === 'string' ? resolved : 'stale_preview';
    finishArchiveRun(runId, 'blocked', { reason, requestedBy });
    return { ok: false, reason };
  }

  let placeholderPlans: PlaceholderPlan[] = [];
  let manifestEpisodeIds: number[] = [];
  let sonarrDeleteCompleted = false;
  let deleteStarted = false;
  let monitoringStarted = false;
  let restoreMonitoring: (() => Promise<boolean>) | undefined;
  let monitoringSnapshot: MonitoringSnapshot | undefined;
  let requestedFileIds: number[] = [];
  const evidence = () => ({ target: { fingerprint: archiveInstanceFingerprint(resolved.inst.url),
    tvdbId: resolved.series.tvdbId, imdbId: resolved.series.imdbId }, fileIds: requestedFileIds, monitoringSnapshot });
  try {
    const [series, files, episodes, queue] = await Promise.all([
      getSonarrSeries(resolved.inst, resolved.series.id),
      getSonarrEpisodeFiles(resolved.inst, resolved.series.id),
      getSonarrEpisodes(resolved.inst, resolved.series.id),
      getSonarrQueue(resolved.inst, resolved.series.id),
    ]);
    if (queue.length > 0) {
      finishArchiveRun(runId, 'blocked', {
        reason: 'active_downloads',
        count: queue.length,
      });
      return { ok: false, reason: 'active_downloads' as ArchiveBlockReason };
    }
    const seasons = [
      ...new Set((series.seasons ?? []).map((season) => season.seasonNumber)),
    ].sort((a, b) => a - b);
    const plannedEpisodes = episodePlan(files, episodes);
    if (
      !plannedEpisodes.complete ||
      hashPlan(resolved.inst.id, series.id, files, episodes, seasons) !== run.planHash
    ) {
      finishArchiveRun(runId, 'stale', { reason: 'stale_preview' });
      return { ok: false, reason: 'stale_preview' as ArchiveBlockReason };
    }

    const recheckSince = Math.floor(Date.now() / 1000) - 60;
    const verifyPlayback = async (since?: number) => {
      if (JSON.stringify(siloConfig) !== JSON.stringify(getSiloProtection())) throw new ArchivePlaybackBlocked('silo_unverifiable');
      const reason = await archivePlaybackBlock(target.ratingKey, since);
      if (reason) throw new ArchivePlaybackBlocked(reason);
      if (JSON.stringify(siloConfig) !== JSON.stringify(getSiloProtection())) throw new ArchivePlaybackBlocked('silo_unverifiable');
    };
    await verifyPlayback();

    if (placeholderConfig.enabled) {
      placeholderPlans = buildPlaceholderPlans({
        config: placeholderConfig,
        runId,
        series,
        files,
        episodes,
      });
      stagePlaceholders(placeholderConfig, placeholderPlans);
      const planByFile = new Map(
        placeholderPlans.map((plan) => [plan.originalFileId, plan])
      );
      const rows = episodes
        .filter((episode) => episode.episodeFileId != null && planByFile.has(episode.episodeFileId))
        .map((episode) => {
          const plan = planByFile.get(episode.episodeFileId!)!;
          return {
            episodeId: episode.id,
            instanceId: resolved.inst.id,
            ratingKey: target.ratingKey,
            sectionId: target.sectionId,
            seriesId: series.id,
            seriesTitle: series.title,
            seasonNumber: episode.seasonNumber!,
            episodeNumber: episode.episodeNumber!,
            episodeTitle: episode.title ?? null,
            originalFileId: plan.originalFileId,
            originalPath: plan.originalPath,
            originalRelativePath: plan.originalRelativePath,
            placeholderPath: plan.targetPath,
            placeholderRelPath: plan.relativePath,
            plexPlaceholderPath: plan.plexPath,
          };
        });
      replacePreparedArchiveEpisodes(rows);
      manifestEpisodeIds = rows.map((row) => row.episodeId);
    }

    const updated: SonarrSeries = {
      ...series,
      monitored: true,
      monitorNewItems: 'all',
      seasons: (series.seasons ?? []).map((season) => ({
        ...season,
        monitored: false,
      })),
    };
    monitoringSnapshot = {
      monitored: series.monitored, monitorNewItems: series.monitorNewItems, seasons: series.seasons,
      episodes: episodes.map(({ id, monitored }) => ({ id, monitored })),
    };
    // Compensate only known, acknowledged preparation changes and only if a fresh
    // read still matches the monitoring state we set. Never restore after DELETE.
    requestedFileIds = files.map((file) => file.id);
    recordArchiveProgress(runId, { phase: 'preparing_monitoring', ...evidence() });
    monitoringStarted = true;
    await updateSonarrSeries(resolved.inst, updated);
    await setSonarrEpisodesMonitored(
      resolved.inst,
      episodes.map((episode) => episode.id),
      false
    );
    restoreMonitoring = async () => {
      const sameInstance = () => getSonarrInstances().some((inst) => inst.id === resolved.inst.id &&
        inst.url === resolved.inst.url && inst.apiKey === resolved.inst.apiKey);
      if (!sameInstance()) return false;
      const readMonitoring = () => Promise.all([
        getSonarrSeries(resolved.inst, series.id), getSonarrEpisodes(resolved.inst, series.id),
      ]);
      const seasonFlags = (value: SonarrSeries) => JSON.stringify((value.seasons ?? [])
        .map(({ seasonNumber, monitored }) => [seasonNumber, monitored]).sort((a, b) => Number(a[0]) - Number(b[0])));
      const episodeFlags = (value: SonarrEpisode[]) => JSON.stringify(value
        .map(({ id, monitored }) => [id, monitored]).sort((a, b) => Number(a[0]) - Number(b[0])));
      const [current, currentEpisodes] = await readMonitoring();
      if (!sameInstance() || current.id !== series.id || current.tvdbId !== series.tvdbId || current.imdbId !== series.imdbId ||
          typeof series.monitored !== 'boolean' || typeof series.monitorNewItems !== 'string' ||
          !series.seasons || series.seasons.some((season) => typeof season.monitored !== 'boolean') ||
          episodes.some((episode) => typeof episode.monitored !== 'boolean') ||
          current.monitored !== true || current.monitorNewItems !== 'all' || seasonFlags(current) !== seasonFlags(updated) ||
          episodeFlags(currentEpisodes) !== episodeFlags(episodes.map((episode) => ({ ...episode, monitored: false })))) return false;
      const oldSeasons = new Map(series.seasons.map((season) => [season.seasonNumber, season.monitored]));
      await updateSonarrSeries(resolved.inst, { ...current, monitored: series.monitored,
        monitorNewItems: series.monitorNewItems, seasons: current.seasons?.map((season) => ({
          ...season, monitored: oldSeasons.get(season.seasonNumber),
        })) });
      if (!sameInstance()) return false;
      await setSonarrEpisodesMonitored(resolved.inst, episodes.filter((episode) => episode.monitored).map((episode) => episode.id), true);
      const [verified, verifiedEpisodes] = await readMonitoring();
      return verified.id === series.id && verified.monitored === series.monitored &&
        verified.monitorNewItems === series.monitorNewItems && seasonFlags(verified) === seasonFlags(series) &&
        episodeFlags(verifiedEpisodes) === episodeFlags(episodes);
    };
    await verifyPlayback(recheckSince);
    recordArchiveProgress(runId, { phase: 'deleting_files', ...evidence() });
    deleteStarted = true;
    await deleteSonarrEpisodeFiles(
      resolved.inst,
      requestedFileIds,
      series.id
    );
    sonarrDeleteCompleted = true;
    recordArchiveProgress(runId, { phase: 'delete_acknowledged', ...evidence() });
    await setSonarrEpisodesMonitored(
      resolved.inst,
      plannedEpisodes.episodeIds,
      true
    );

    const [verifiedSeries, remaining, verifiedEpisodes] = await Promise.all([
      getSonarrSeries(resolved.inst, series.id),
      getSonarrEpisodeFiles(resolved.inst, series.id),
      getSonarrEpisodes(resolved.inst, series.id),
    ]);
    const archivedEpisodeIds = new Set(plannedEpisodes.episodeIds);
    const originalEpisodeIds = new Set(episodes.map((episode) => episode.id));
    const verified =
      verifiedSeries.monitored === true &&
      verifiedSeries.monitorNewItems === 'all' &&
      (verifiedSeries.seasons ?? []).every((season) => season.monitored === false) &&
      remaining.length === 0 &&
      verifiedEpisodes.length === episodes.length &&
      verifiedEpisodes.every((episode) => originalEpisodeIds.has(episode.id)) &&
      verifiedEpisodes.every((episode) =>
        archivedEpisodeIds.has(episode.id)
          ? episode.monitored === true &&
            episode.hasFile === false &&
            !episode.episodeFileId
          : episode.monitored === false
      );
    if (!verified) throw new Error('Sonarr archive verification failed');
    if (placeholderConfig.enabled) {
      publishPlaceholders(placeholderConfig, placeholderPlans);
      setArchiveEpisodesStatus(resolved.inst.id, manifestEpisodeIds, 'archived');
      if (placeholderConfig.plexRefresh && getMediaServerType() === 'plex') {
        const baseUrl = getPlexBaseUrl();
        const token = getServerToken();
        if (baseUrl && token) {
          try {
            await refreshPlexSection(baseUrl, token, target.sectionId);
          } catch (error) {
            logEvent('warn', 'archive', `Plex refresh failed for ${target.title}: ${String(error)}`);
          }
        }
      }
    }

    const result = {
      ok: true,
      deletedFiles: files.length,
      archivedEpisodes: plannedEpisodes.episodeIds.length,
      deletedBytes: files.reduce((sum, file) => sum + (file.size ?? 0), 0),
      placeholders: placeholderPlans.length,
    };
    finishArchiveRun(runId, 'succeeded', result);
    logEvent(
      'warn',
      'archive',
      `Archived ${target.title}: removed ${files.length} episode files through Sonarr.`
    );
    return result;
  } catch (error) {
    const restored = !deleteStarted && restoreMonitoring ? await restoreMonitoring().catch(() => false) : false;
    const uncertainDelete = deleteStarted && !sonarrDeleteCompleted;
    if (placeholderConfig.enabled && !uncertainDelete) {
      try { cleanupStaging(placeholderConfig.archiveRoot, placeholderPlans[0]?.stagingPath); }
      catch { logEvent('warn', 'archive', `Could not clean archive staging for run ${runId}.`); }
      if (manifestEpisodeIds.length > 0) {
        setArchiveEpisodesStatus(
          resolved.inst.id,
          manifestEpisodeIds,
          sonarrDeleteCompleted ? 'archived' : 'failed',
          String(error)
        );
      }
    }
    const result = {
      ok: false,
      reason: uncertainDelete ? 'delete_outcome_unknown' as const : error instanceof ArchivePlaybackBlocked ? error.reason : 'sonarr_unavailable' as const,
      ...(error instanceof ArchivePlaybackBlocked ? {} : { message: String(error) }),
      ...(monitoringStarted && !deleteStarted ? { monitoring: restored ? 'restored' : 'needs_review' } : {}),
      ...(monitoringStarted && !restored ? evidence() : {}),
      ...(deleteStarted ? { deleteAcknowledged: sonarrDeleteCompleted } : {}),
    };
    const needsReview = deleteStarted || (monitoringStarted && !restored);
    finishArchiveRun(runId, needsReview ? 'needs_review' : error instanceof ArchivePlaybackBlocked ? 'blocked' : 'failed', result);
    logEvent('error', 'archive', `Archive failed for ${target.title}: ${String(error)}`);
    return result;
  }
}