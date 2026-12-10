import { NextResponse } from 'next/server';
import { mergeRatingProtection } from '@/lib/rating-protection';
import { mergeMaintainerrRules } from '@/lib/maintainerr-rules';
import { requireAdmin } from '@/lib/auth';
import { errorResponse } from '@/lib/route-helpers';
import { normalizeSiloUrl } from '@/lib/silo';
import { normalizeIntegrationBase } from '@/lib/integration-url';
import {
  getPlexBaseUrl,
  getMachineId,
  getMediaServerType,
  getServerBaseUrl,
  getServerName,
  getPlexSections,
  getSeerrUrl,
  getStorageMappings,
  getJobSchedules,
  getManagedSectionIds,
  getAppTitle,
  getAppUrl,
  getTautulliUrl,
  getPlexWatchSource,
  getTracearrUrl,
  getTracearrKey,
  getTracearrServerId,
  getSiloProtection,
  isTracearrConfigured,
  isApiKeyConfigured,
  isAutomationBridgeEnabled,
  isSeerrConfigured,
  isServerConfigured,
  isTautulliConfigured,
  readSetting,
  setStorageMappings,
  setJobSchedules,
  setManagedSectionIds,
  setApiKey,
  setAutomationBridgeEnabled,
  setAppTitle,
  setAppUrl,
  getApiKey,
  getBackupRetention,
  setBackupRetention,
  writeSetting,
  getSonarrInstances,
  getRadarrInstances,
  setSonarrInstances,
  setRadarrInstances,
  type ArrInstance,
  type JobSchedule,
  getMaintainerrConfig,
  setMaintainerrConfig,
  getArchivePlaceholderConfig,
  getOrCreateArchiveWebhookSecret,
  setArchivePlaceholderConfig,
} from '@/lib/settings';
import { validateArchivePathSettings, validatePlaceholderConfig } from '@/lib/archive-files';

export const runtime = 'nodejs';

/** Strip apiKey from instances before sending to the client; report hasKey only. */
function sanitizeInstances(instances: ArrInstance[]) {
  return instances.map((i) => ({
    id: i.id,
    name: i.name,
    url: i.url,
    hasKey: !!i.apiKey,
    deleteAfterSourceId: i.deleteAfterSourceId ?? '',
  }));
}

interface IncomingInstance {
  id?: string;
  name?: string;
  url: string;
  apiKey?: string;
  deleteAfterSourceId?: string;
}

/** Merge incoming instances with the saved ones: a blank apiKey keeps the
 *  existing key for that id (so the UI never has to round-trip secrets). */
function mergeInstances(
  incoming: IncomingInstance[],
  existing: ArrInstance[]
): ArrInstance[] {
  const byId = new Map(existing.map((i) => [i.id, i]));
  return incoming
    .filter((i) => i && typeof i.url === 'string' && i.url.trim())
    .map((i) => {
      const url = i.url.trim().replace(/\/$/, '');
      const id = (i.id && String(i.id).trim()) || url;
      const prev = byId.get(id);
      return {
        id,
        name: String(i.name ?? '').trim(),
        url,
        apiKey: (i.apiKey && String(i.apiKey).trim()) || prev?.apiKey || '',
        deleteAfterSourceId: i.deleteAfterSourceId ?? prev?.deleteAfterSourceId ?? '',
      };
    });
}

/** Current settings. Service secrets are reported as booleans, never returned;
 *  the automation `apiKey` is the one exception (masked+copyable in the UI). */
export async function GET() {
  try {
    await requireAdmin();
    return NextResponse.json({
      mediaServerType: getMediaServerType(),
      mediaServer: {
        type: getMediaServerType(),
        configured: isServerConfigured(),
        url: getServerBaseUrl(),
        name: getServerName(),
      },
      plex: {
        configured: isServerConfigured(),
        baseUrl: getPlexBaseUrl(),
        machineId: getMachineId(),
        serverName: readSetting('plex_server_name'),
      },
      tautulli: {
        url: getTautulliUrl(),
        configured: isTautulliConfigured(),
      },
      plexWatchSource: getPlexWatchSource(),
      silo: (() => {
        const { enabled, url, apiKey, tracearrServerId } = getSiloProtection();
        return { enabled, url, hasKey: !!apiKey, tracearrServerId };
      })(),
      tracearr: {
        url: getTracearrUrl(),
        serverId: getTracearrServerId(),
        hasKey: !!getTracearrKey(),
        configured: isTracearrConfigured(),
      },
      seerr: {
        url: getSeerrUrl(),
        configured: isSeerrConfigured(),
      },
      sonarr: { instances: sanitizeInstances(getSonarrInstances()) },
      radarr: { instances: sanitizeInstances(getRadarrInstances()) },
      jobSchedules: getJobSchedules(),
      sections: getPlexSections(),
      managedSectionIds: getManagedSectionIds(),
      storageMappings: getStorageMappings(),
      appTitle: getAppTitle(),
      appUrl: getAppUrl(),
      apiKeyConfigured: isApiKeyConfigured(),
      // The automation key IS returned (admin-only route) so the UI can show a
      // masked copy-able field, Servarr-style. Service secrets stay hidden.
      apiKey: getApiKey() ?? '',
      automationBridgeEnabled: isAutomationBridgeEnabled(),
      maintainerr: getMaintainerrConfig(),
      archivePlaceholders: {
        ...getArchivePlaceholderConfig(),
        webhookSecret: getOrCreateArchiveWebhookSecret(),
      },
      backupRetention: getBackupRetention(),
    });
  } catch (e) {
    return errorResponse(e);
  }
}

interface PutBody {
  plexServer?: {
    machineId: string;
    baseUrl: string;
    serverToken: string;
    serverName?: string;
  };
  tautulli?: { url: string; apiKey?: string };
  plexWatchSource?: 'tautulli' | 'tracearr';
  silo?: { enabled: boolean; url: string; apiKey?: string; tracearrServerId?: string };
  tracearr?: { url: string; apiKey?: string; serverId?: string };
  seerr?: { url: string; apiKey?: string };
  sonarrInstances?: IncomingInstance[];
  radarrInstances?: IncomingInstance[];
  jobSchedules?: Record<string, JobSchedule>;
  storageMappings?: { sectionId: string; path: string }[];
  managedSectionIds?: string[];
  /** Manual override of the Plex base URL (host/port/SSL all in one). */
  plexBaseUrl?: string;
  appTitle?: string;
  appUrl?: string;
  /** New API key value, or '' to clear it. */
  apiKey?: string;
  /** Expose closed, currently unprotected campaign releases via the read-only API. */
  automationBridgeEnabled?: boolean;
  maintainerr?: {
    url?: string;
    movieCollectionId?: number | null;
    showCollectionId?: number | null;
    movieCollectionIds?: number[];
    showCollectionIds?: number[];
    watchAgeDays?: number;
    observationDays?: number;
    automaticRules?: unknown;
    ratingProtection?: unknown;
    requireMassApproval?: boolean;
    enabled?: boolean;
  };
  archivePlaceholders?: {
    enabled?: boolean;
    archiveRoot?: string;
    plexArchiveRoot?: string;
    templatePath?: string;
    automaticRestore?: boolean;
    plexRefresh?: boolean;
    webhookSecret?: string;
  };
  /** How many backup files to keep (oldest pruned first). */
  backupRetention?: number;
}

/** Update settings. Only provided fields are changed. */
export async function PUT(req: Request) {
  try {
    await requireAdmin();
    const body = (await req.json()) as PutBody;

    if (Array.isArray(body.sonarrInstances)) {
      const instances = mergeInstances(body.sonarrInstances, getSonarrInstances());
      if (instances.some((target) => target.deleteAfterSourceId &&
          (!instances.some((source) => source.id === target.deleteAfterSourceId &&
            source.id !== target.id && source.url !== target.url && !source.deleteAfterSourceId)))) {
        return NextResponse.json({ error: 'invalid_sonarr_delete_source' }, { status: 400 });
      }
    }

    // Validate before writing any settings; blank IDs deliberately deselect.
    if (body.plexWatchSource !== undefined && !['tautulli', 'tracearr'].includes(body.plexWatchSource)) {
      return NextResponse.json({ error: 'invalid_watch_source' }, { status: 400 });
    }
    if (body.tracearr !== undefined && (!body.tracearr ||
        typeof body.tracearr.url !== 'string' ||
        (body.tracearr.apiKey !== undefined && typeof body.tracearr.apiKey !== 'string') ||
        (body.tracearr.serverId !== undefined && (typeof body.tracearr.serverId !== 'string' ||
          (body.tracearr.serverId !== '' && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(body.tracearr.serverId)))))) {
      return NextResponse.json({ error: 'invalid_tracearr_settings' }, { status: 400 });
    }
    let tracearrUrl = '';
    try {
      if (body.tracearr?.url.trim()) tracearrUrl = normalizeIntegrationBase(body.tracearr.url);
    } catch {
      return NextResponse.json({ error: 'invalid_tracearr_settings' }, { status: 400 });
    }
    let siloUrl = '';
    if (body.silo !== undefined) {
      const silo = body.silo;
      try {
        if (!silo || typeof silo.enabled !== 'boolean' || typeof silo.url !== 'string' ||
            (silo.apiKey !== undefined && (typeof silo.apiKey !== 'string' || /[\r\n]/.test(silo.apiKey))) ||
            (silo.tracearrServerId !== undefined && (typeof silo.tracearrServerId !== 'string' ||
              (silo.tracearrServerId !== '' && !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(silo.tracearrServerId))))) throw new Error();
        siloUrl = silo.url.trim() ? normalizeSiloUrl(silo.url) : '';
        const saved = getSiloProtection();
        if (silo.enabled && (!siloUrl || !(silo.apiKey?.trim() || (saved.url === siloUrl && saved.apiKey)))) throw new Error();
      } catch {
        return NextResponse.json({ error: 'invalid_silo_settings' }, { status: 400 });
      }
    }
    if (body.silo) {
      const saved = getSiloProtection();
      if (body.silo.apiKey?.trim() || saved.url !== siloUrl) writeSetting('silo_api_key', body.silo.apiKey?.trim() ?? '');
      writeSetting('silo_url', siloUrl);
      writeSetting('silo_protection_enabled', body.silo.enabled ? '1' : '0');
      if (body.silo.tracearrServerId !== undefined) writeSetting('silo_tracearr_server_id', body.silo.tracearrServerId);
    }
    if (body.plexWatchSource !== undefined) writeSetting('plex_watch_source', body.plexWatchSource);
    if (body.tracearr) {
      writeSetting('tracearr_url', tracearrUrl);
      if (body.tracearr.apiKey?.trim()) writeSetting('tracearr_api_key', body.tracearr.apiKey.trim());
      if (body.tracearr.serverId !== undefined) writeSetting('tracearr_server_id', body.tracearr.serverId);
    }

    if (body.plexServer) {
      const p = body.plexServer;
      writeSetting('plex_machine_id', p.machineId);
      writeSetting('plex_base_url', p.baseUrl);
      writeSetting('plex_server_token', p.serverToken);
      if (p.serverName) writeSetting('plex_server_name', p.serverName);
    }

    if (body.tautulli) {
      writeSetting('tautulli_url', body.tautulli.url);
      // Empty/absent apiKey keeps the existing one (so the UI can omit it).
      if (body.tautulli.apiKey) {
        writeSetting('tautulli_api_key', body.tautulli.apiKey);
      }
    }

    if (body.seerr) {
      writeSetting('seerr_url', body.seerr.url);
      if (body.seerr.apiKey) writeSetting('seerr_api_key', body.seerr.apiKey);
    }

    if (Array.isArray(body.sonarrInstances)) {
      setSonarrInstances(
        mergeInstances(body.sonarrInstances, getSonarrInstances())
      );
    }
    if (Array.isArray(body.radarrInstances)) {
      setRadarrInstances(
        mergeInstances(body.radarrInstances, getRadarrInstances())
      );
    }

    if (body.jobSchedules && typeof body.jobSchedules === 'object') {
      setJobSchedules(body.jobSchedules);
    }

    if (Array.isArray(body.storageMappings)) {
      setStorageMappings(
        body.storageMappings
          .filter((m) => m && typeof m.sectionId === 'string')
          .map((m) => ({ sectionId: m.sectionId, path: String(m.path ?? '').trim() }))
          .filter((m) => m.path.length > 0)
      );
    }

    if (Array.isArray(body.managedSectionIds)) {
      setManagedSectionIds(body.managedSectionIds.map(String));
    }

    if (typeof body.plexBaseUrl === 'string' && body.plexBaseUrl.trim()) {
      writeSetting('plex_base_url', body.plexBaseUrl.trim());
    }

    if (typeof body.appTitle === 'string') {
      setAppTitle(body.appTitle);
    }

    if (typeof body.appUrl === 'string') {
      setAppUrl(body.appUrl);
    }

    if (typeof body.apiKey === 'string') {
      setApiKey(body.apiKey.trim());
    }

    if (typeof body.automationBridgeEnabled === 'boolean') {
      setAutomationBridgeEnabled(body.automationBridgeEnabled);
    }

    if (body.maintainerr && typeof body.maintainerr === 'object') {
      const current = getMaintainerrConfig();
      if (body.maintainerr.requireMassApproval !== undefined && typeof body.maintainerr.requireMassApproval !== 'boolean') {
        return NextResponse.json({ error: 'maintainerr_invalid_mass_approval' }, { status: 400 });
      }
      let automaticRules = current.automaticRules;
      let ratingProtection = current.ratingProtection;
      if (body.maintainerr.ratingProtection !== undefined) {
        try { ratingProtection = mergeRatingProtection(body.maintainerr.ratingProtection, current.ratingProtection); }
        catch { return NextResponse.json({ error: 'maintainerr_invalid_rating_protection' }, { status: 400 }); }
      }
      if (body.maintainerr.automaticRules !== undefined) {
        try {
          automaticRules = mergeMaintainerrRules(body.maintainerr.automaticRules, current.automaticRules);
        } catch {
          return NextResponse.json({ error: 'maintainerr_invalid_automatic_rules' }, { status: 400 });
        }
      }
      const id = (value: unknown, fallback: number | null) =>
        value === null
          ? null
          : Number.isSafeInteger(Number(value)) && Number(value) > 0
            ? Number(value)
            : fallback;
      const nextMaintainerr = {
        requireMassApproval: body.maintainerr.requireMassApproval ?? current.requireMassApproval ?? true,
        ratingProtection,
        ...(body.maintainerr.automaticRules !== undefined ? { automaticRules } : {}),
        url: typeof body.maintainerr.url === 'string'
          ? body.maintainerr.url
          : current.url,
        movieCollectionId: id(
          body.maintainerr.movieCollectionId,
          current.movieCollectionId
        ),
        showCollectionId: id(
          body.maintainerr.showCollectionId,
          current.showCollectionId
        ),
        watchAgeDays: typeof body.maintainerr.watchAgeDays === 'number'
          ? body.maintainerr.watchAgeDays
          : current.watchAgeDays,
        observationDays: typeof body.maintainerr.observationDays === 'number'
          ? body.maintainerr.observationDays
          : current.observationDays,
        enabled: typeof body.maintainerr.enabled === 'boolean'
          ? body.maintainerr.enabled
          : current.enabled,
      };
      const movieCollectionIds = body.maintainerr.movieCollectionIds ??
        (body.maintainerr.movieCollectionId !== undefined
          ? (nextMaintainerr.movieCollectionId === null ? [] : [nextMaintainerr.movieCollectionId])
          : current.movieCollectionIds);
      const showCollectionIds = body.maintainerr.showCollectionIds ??
        (body.maintainerr.showCollectionId !== undefined
          ? (nextMaintainerr.showCollectionId === null ? [] : [nextMaintainerr.showCollectionId])
          : current.showCollectionIds);
      if (body.maintainerr.movieCollectionIds === null || body.maintainerr.showCollectionIds === null ||
          !Array.isArray(movieCollectionIds) || !Array.isArray(showCollectionIds) ||
          movieCollectionIds.length + showCollectionIds.length > 200 ||
          [...movieCollectionIds, ...showCollectionIds].some((value) => !Number.isSafeInteger(value) || value <= 0)) {
        return NextResponse.json({ error: 'maintainerr_invalid_collections' }, { status: 400 });
      }
      const collectionIds = [...movieCollectionIds, ...showCollectionIds];
      if (
        nextMaintainerr.enabled &&
        (!nextMaintainerr.url.trim() ||
          collectionIds.length === 0)
      ) {
        return NextResponse.json(
          { error: 'maintainerr_incomplete' },
          { status: 400 }
        );
      }
      if (
        new Set(collectionIds).size !== collectionIds.length
      ) {
        return NextResponse.json(
          { error: 'maintainerr_duplicate_collection' },
          { status: 400 }
        );
      }
      if (
        !Number.isInteger(nextMaintainerr.watchAgeDays) ||
        nextMaintainerr.watchAgeDays < 1 ||
        nextMaintainerr.watchAgeDays > 3650
      ) {
        return NextResponse.json(
          { error: 'maintainerr_invalid_watch_age' },
          { status: 400 }
        );
      }
      if (
        !Number.isInteger(nextMaintainerr.observationDays) ||
        nextMaintainerr.observationDays < 1 ||
        nextMaintainerr.observationDays > 365
      ) {
        return NextResponse.json(
          { error: 'maintainerr_invalid_observation_days' },
          { status: 400 }
        );
      }
      setMaintainerrConfig({ ...nextMaintainerr, movieCollectionIds, showCollectionIds });
    }

    if (body.archivePlaceholders && typeof body.archivePlaceholders === 'object') {
      const current = getArchivePlaceholderConfig();
      const nextArchive = {
        enabled: typeof body.archivePlaceholders.enabled === 'boolean'
          ? body.archivePlaceholders.enabled : current.enabled,
        archiveRoot: typeof body.archivePlaceholders.archiveRoot === 'string'
          ? body.archivePlaceholders.archiveRoot : current.archiveRoot,
        plexArchiveRoot: typeof body.archivePlaceholders.plexArchiveRoot === 'string'
          ? body.archivePlaceholders.plexArchiveRoot : current.plexArchiveRoot,
        templatePath: typeof body.archivePlaceholders.templatePath === 'string'
          ? body.archivePlaceholders.templatePath : current.templatePath,
        automaticRestore: typeof body.archivePlaceholders.automaticRestore === 'boolean'
          ? body.archivePlaceholders.automaticRestore : current.automaticRestore,
        plexRefresh: typeof body.archivePlaceholders.plexRefresh === 'boolean'
          ? body.archivePlaceholders.plexRefresh : current.plexRefresh,
        webhookSecret: typeof body.archivePlaceholders.webhookSecret === 'string'
          ? body.archivePlaceholders.webhookSecret : current.webhookSecret,
      };
      if (nextArchive.enabled && !nextArchive.plexArchiveRoot.trim()) {
        return NextResponse.json({ error: 'archive_plex_root_required' }, { status: 400 });
      }
      try {
        validateArchivePathSettings(nextArchive);
        validatePlaceholderConfig(nextArchive);
      } catch (error) {
        return NextResponse.json(
          { error: 'archive_config_invalid', message: String(error) },
          { status: 400 }
        );
      }
      setArchivePlaceholderConfig(nextArchive);
    }

    if (typeof body.backupRetention === 'number' && body.backupRetention >= 1) {
      setBackupRetention(body.backupRetention);
    }

    return NextResponse.json({ ok: true });
  } catch (e) {
    return errorResponse(e);
  }
}
