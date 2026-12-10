import { createHmac, randomUUID } from 'node:crypto';
import { defaultRatingProtection, mergeRatingProtection, type RatingProtectionConfig } from './rating-protection';
import { deleteSetting, getSetting, setSetting, resetMaintainerrRuleTracking } from './queries';
import { defaultMaintainerrRules, mergeMaintainerrRules, type MaintainerrAutomaticRules } from './maintainerr-rules';
import { decryptSecret, encryptSecret } from './crypto';
import { pendingMemberships } from './maintainerr-journal';
import {
  DEFAULT_BACKUP_RETENTION,
  DEFAULT_JOB_SCHEDULES,
  SESSION_SECRET,
  type JobSchedule,
} from './config';

/**
 * Typed accessors over the settings key/value table. Token fields are encrypted
 * at rest. Keep all setting keys defined here so callers never use raw strings.
 */

// Keys whose values are secrets (encrypted before storage).
const SECRET_KEYS = new Set([
  'plex_admin_token',
  'plex_server_token',
  // Jellyfin / Emby access tokens (mirror the Plex token keys per backend).
  'jellyfin_token',
  'jellyfin_admin_token',
  'emby_token',
  'emby_admin_token',
  'tautulli_api_key',
  'tracearr_api_key',
  'silo_api_key',
  'seerr_api_key',
  'api_key',
  // Whole JSON blob encrypted at rest (each instance holds an apiKey).
  'sonarr_instances',
  'radarr_instances',
  'archive_webhook_secret',
]);

export function readSetting(key: string): string | null {
  const raw = getSetting(key);
  if (raw == null) return null;
  return SECRET_KEYS.has(key) ? decryptSecret(raw) : raw;
}

export function writeSetting(key: string, value: string): void {
  setSetting(key, SECRET_KEYS.has(key) ? encryptSecret(value) : value);
}

// --- Media server (Plex / Jellyfin / Emby) ---
// Keeparr targets ONE media server at a time, chosen at setup (like Seerr's
// `mediaServerType`). Existing installs predate this key, so it defaults to
// 'plex' — a Plex deployment keeps reading its `plex_*` keys with no migration.
export type MediaServerType = 'plex' | 'jellyfin' | 'emby';

export function getMediaServerType(): MediaServerType {
  const v = readSetting('media_server_type');
  return v === 'jellyfin' || v === 'emby' ? v : 'plex';
}

export function setMediaServerType(type: MediaServerType): void {
  writeSetting('media_server_type', type);
}

// Per-backend settings-key map. Plex keeps its historical key names (so nothing
// changes for existing installs); Jellyfin/Emby use a uniform `<type>_*` scheme.
export type ServerField = 'url' | 'token' | 'id' | 'name' | 'ownerId' | 'adminToken';
const SERVER_KEYS: Record<MediaServerType, Record<ServerField, string>> = {
  plex: {
    url: 'plex_base_url',
    token: 'plex_server_token',
    id: 'plex_machine_id',
    name: 'plex_server_name',
    ownerId: 'plex_owner_id',
    adminToken: 'plex_admin_token',
  },
  jellyfin: {
    url: 'jellyfin_url',
    token: 'jellyfin_token',
    id: 'jellyfin_server_id',
    name: 'jellyfin_server_name',
    ownerId: 'jellyfin_owner_id',
    adminToken: 'jellyfin_admin_token',
  },
  emby: {
    url: 'emby_url',
    token: 'emby_token',
    id: 'emby_server_id',
    name: 'emby_server_name',
    ownerId: 'emby_owner_id',
    adminToken: 'emby_admin_token',
  },
};
const skey = (field: ServerField) => SERVER_KEYS[getMediaServerType()][field];

/** Write a backend connection field by logical name (keeps key names centralized). */
export function setServerField(
  type: MediaServerType,
  field: ServerField,
  value: string
): void {
  writeSetting(SERVER_KEYS[type][field], value);
}

// Generic, backend-aware accessors. For 'plex' (the default) these resolve to the
// exact same keys/values as before, so Plex behavior is unchanged.
export const getServerBaseUrl = () => readSetting(skey('url'));
export const getServerToken = () => readSetting(skey('token'));
export const getServerId = () => readSetting(skey('id'));
export const getServerName = () => readSetting(skey('name'));
export const getOwnerId = () => readSetting(skey('ownerId'));
export const getAdminToken = () => readSetting(skey('adminToken'));

// Plex-specific aliases kept for the Plex-only code paths (discovery, identity).
export const getMachineId = () => readSetting('plex_machine_id');
export const getPlexBaseUrl = () => readSetting('plex_base_url');

/** True once an admin has connected a media server (per the configured type). */
export function isServerConfigured(): boolean {
  if (getMediaServerType() === 'plex') {
    return !!getMachineId() && !!getPlexBaseUrl() && !!getServerToken();
  }
  // Jellyfin/Emby: a base URL + access token is enough to read the server.
  return !!getServerBaseUrl() && !!getServerToken();
}

// --- Tautulli ---
export const getTautulliUrl = () => readSetting('tautulli_url');
export const getTautulliKey = () => readSetting('tautulli_api_key');
export const isTautulliConfigured = () =>
  !!getTautulliUrl() && !!getTautulliKey();

// Explicit source selection avoids silently falling back to stale Tautulli data.
export const getPlexWatchSource = (): 'tautulli' | 'tracearr' =>
  readSetting('plex_watch_source') === 'tracearr' ? 'tracearr' : 'tautulli';
export const getTracearrUrl = () => readSetting('tracearr_url');
export const getTracearrKey = () => readSetting('tracearr_api_key');
export const getTracearrServerId = () => readSetting('tracearr_server_id');
export const getSiloProtection = () => ({
  enabled: readSetting('silo_protection_enabled') === '1',
  url: readSetting('silo_url') ?? '',
  apiKey: readSetting('silo_api_key') ?? '',
  tracearrServerId: readSetting('silo_tracearr_server_id') ?? '',
});
export const isTracearrConfigured = () =>
  !!getTracearrUrl() && !!getTracearrKey() && !!getTracearrServerId();

/**
 * Whether watch data is available for the configured backend (drives the Watched
 * filter, the watched badge, and the Big Picture never-watched metric): Plex needs
 * Tautulli; Jellyfin/Emby have native watch data once connected.
 */
export const isWatchAvailable = () =>
  getMediaServerType() === 'plex'
    ? (getPlexWatchSource() === 'tracearr' ? isTracearrConfigured() : isTautulliConfigured())
    : isServerConfigured();

/**
 * Stable, non-secret identity for the currently configured watch source. A
 * successful refresh stores this value so consumers cannot mistake an old
 * source's `ok` job state for a refresh of newly changed connection settings.
 */
export function getWatchSourceFingerprint(): string | null {
  if (!isWatchAvailable()) return null;
  const type = getMediaServerType();
  const source =
    type === 'plex'
      ? (getPlexWatchSource() === 'tracearr'
        ? [type, 'tracearr-v2', getTracearrUrl(), getTracearrKey(), getTracearrServerId(),
          getServerId(), getServerBaseUrl(), getServerToken()]
        : [type, getTautulliUrl(), getTautulliKey()])
      : [type, getServerId(), getServerBaseUrl(), getServerToken()];
  // This is a cache identity, not a password verifier. Key it so a stored
  // fingerprint cannot be used to guess the upstream credentials offline.
  return createHmac('sha256', SESSION_SECRET).update('watch-source:v1\0')
    .update(JSON.stringify(source)).digest('hex');
}

// --- Seerr ---
export const getSeerrUrl = () => readSetting('seerr_url');
export const getSeerrKey = () => readSetting('seerr_api_key');
export const isSeerrConfigured = () => !!getSeerrUrl() && !!getSeerrKey();

// --- Sonarr / Radarr (N instances each; stored as an encrypted JSON array) ---
export interface ArrInstance {
  id: string;
  name: string;
  url: string;
  apiKey: string;
  /** Explicit source whose confirmed removal permits Maintainerr follow-up deletion. */
  deleteAfterSourceId?: string;
}

function readArrInstances(key: string): ArrInstance[] {
  const raw = readSetting(key);
  if (!raw) return [];
  try {
    const arr = JSON.parse(raw);
    if (!Array.isArray(arr)) return [];
    return arr
      .filter((i) => i && typeof i.url === 'string')
      .map((i) => ({
        id: String(i.id ?? i.url),
        name: String(i.name ?? '').trim(),
        url: String(i.url).trim().replace(/\/$/, ''),
        apiKey: String(i.apiKey ?? ''),
        ...(typeof i.deleteAfterSourceId === 'string' && i.deleteAfterSourceId
          ? { deleteAfterSourceId: i.deleteAfterSourceId } : {}),
      }));
  } catch {
    return [];
  }
}

export const getSonarrInstances = () => readArrInstances('sonarr_instances');
export const getRadarrInstances = () => readArrInstances('radarr_instances');

export function setSonarrInstances(instances: ArrInstance[]): void {
  writeSetting('sonarr_instances', JSON.stringify(instances));
}
export function setRadarrInstances(instances: ArrInstance[]): void {
  writeSetting('radarr_instances', JSON.stringify(instances));
}

/** True once at least one Sonarr or Radarr instance is configured. */
export const isArrConfigured = () =>
  getSonarrInstances().length > 0 || getRadarrInstances().length > 0;

// --- Keeparr-managed Plex-only placeholders ---
export interface ArchivePlaceholderConfig {
  enabled: boolean;
  archiveRoot: string;
  plexArchiveRoot: string;
  templatePath: string;
  automaticRestore: boolean;
  plexRefresh: boolean;
  webhookSecret: string;
}

export const DEFAULT_ARCHIVE_PLACEHOLDER_TEMPLATE =
  '/placeholder/plex_platzhalter_comic.mp4';

export function getArchivePlaceholderConfig(): ArchivePlaceholderConfig {
  const configuredTemplate = readSetting('archive_placeholder_template')?.trim();
  return {
    enabled: readSetting('archive_placeholder_enabled') === 'true',
    archiveRoot: readSetting('archive_placeholder_root') ?? '/archive',
    plexArchiveRoot: readSetting('archive_plex_root') ?? '',
    templatePath: configuredTemplate || DEFAULT_ARCHIVE_PLACEHOLDER_TEMPLATE,
    automaticRestore: readSetting('archive_automatic_restore') !== 'false',
    plexRefresh: readSetting('archive_plex_refresh') !== 'false',
    webhookSecret: readSetting('archive_webhook_secret') ?? '',
  };
}

export function setArchivePlaceholderConfig(
  config: Omit<ArchivePlaceholderConfig, 'webhookSecret'> & { webhookSecret?: string }
): ArchivePlaceholderConfig {
  writeSetting('archive_placeholder_enabled', config.enabled ? 'true' : 'false');
  writeSetting('archive_placeholder_root', config.archiveRoot.trim());
  writeSetting('archive_plex_root', config.plexArchiveRoot.trim());
  writeSetting('archive_placeholder_template', config.templatePath.trim());
  writeSetting('archive_automatic_restore', config.automaticRestore ? 'true' : 'false');
  writeSetting('archive_plex_refresh', config.plexRefresh ? 'true' : 'false');
  const secret = config.webhookSecret?.trim() ||
    getArchivePlaceholderConfig().webhookSecret || randomUUID().replaceAll('-', '');
  writeSetting('archive_webhook_secret', secret);
  return getArchivePlaceholderConfig();
}

export function getOrCreateArchiveWebhookSecret(): string {
  const existing = getArchivePlaceholderConfig().webhookSecret;
  if (existing) return existing;
  const secret = randomUUID().replaceAll('-', '');
  writeSetting('archive_webhook_secret', secret);
  return secret;
}

// --- Stable per-install client/device ids (generated once, then persisted) ---

/** Stable X-Plex-Client-Identifier for the plex.tv PIN flow. */
export function getPlexClientId(): string {
  return getOrCreateId('plex_client_id');
}

/** Stable device id for the Jellyfin/Emby MediaBrowser auth header. */
export function getMediaDeviceId(): string {
  return getOrCreateId('media_device_id');
}

function getOrCreateId(key: string): string {
  let id = readSetting(key);
  if (!id) {
    id = randomUUID();
    writeSetting(key, id);
  }
  return id;
}

// --- Scheduled job schedules (per job: interval minutes or daily HH:MM) ---
export type { JobSchedule };

export function getJobSchedules(): Record<string, JobSchedule> {
  const out: Record<string, JobSchedule> = { ...DEFAULT_JOB_SCHEDULES };
  const raw = readSetting('job_schedules');
  if (raw) {
    try {
      const parsed = JSON.parse(raw) as Record<string, JobSchedule>;
      for (const [k, v] of Object.entries(parsed)) {
        if (v && (v.type === 'interval' || v.type === 'daily' || v.type === 'weekly')) {
          out[k] = v;
        }
      }
    } catch {
      /* fall back to defaults */
    }
  }
  return out;
}

export function setJobSchedules(schedules: Record<string, JobSchedule>): void {
  writeSetting('job_schedules', JSON.stringify({ ...getJobSchedules(), ...schedules }));
}

// --- Public app URL (Plex auth forwardUrl); overrides the APP_URL env var ---
export const getAppUrl = () => readSetting('app_url') ?? '';
export const setAppUrl = (url: string) => writeSetting('app_url', url.trim());

// --- Plex sections (captured during sync; drives the library lists + storage) ---
export interface StoredSection {
  id: string;
  title: string;
  type: string;
  /** On-disk folder(s) Plex reports for this library (server-side paths). */
  paths?: string[];
}

export function getPlexSections(): StoredSection[] {
  const raw = readSetting('plex_sections');
  if (!raw) return [];
  try {
    const arr = JSON.parse(raw);
    if (!Array.isArray(arr)) return [];
    // Back-compat: older rows lack `paths`.
    return (arr as StoredSection[]).map((s) => ({ paths: [], ...s }));
  } catch {
    return [];
  }
}

// --- Storage mappings (section id -> container path to measure free space) ---
export interface StoredStorageMapping {
  sectionId: string;
  path: string;
}

export function getStorageMappings(): StoredStorageMapping[] {
  const raw = readSetting('storage_mappings');
  if (!raw) return [];
  try {
    const arr = JSON.parse(raw);
    return Array.isArray(arr) ? (arr as StoredStorageMapping[]) : [];
  } catch {
    return [];
  }
}

export function setStorageMappings(mappings: StoredStorageMapping[]): void {
  writeSetting('storage_mappings', JSON.stringify(mappings));
}

export function setPlexSections(sections: StoredSection[]): void {
  writeSetting('plex_sections', JSON.stringify(sections));
}

// --- Managed libraries (which Plex sections Keeparr tracks; empty = all) ---
export function getManagedSectionIds(): string[] {
  const raw = readSetting('managed_section_ids');
  if (!raw) return [];
  try {
    const arr = JSON.parse(raw);
    return Array.isArray(arr) ? arr.map(String) : [];
  } catch {
    return [];
  }
}

export function setManagedSectionIds(ids: string[]): void {
  writeSetting('managed_section_ids', JSON.stringify(ids));
}

/** Discovered sections, filtered to the managed set (all when none chosen). */
export function getManagedSections(): StoredSection[] {
  const managed = new Set(getManagedSectionIds());
  const all = getPlexSections();
  return managed.size === 0 ? all : all.filter((s) => managed.has(s.id));
}

// --- Access control ---
/** Whether any Plex user with server access may sign in (vs only enabled users). */
export function getOpenSignin(): boolean {
  return readSetting('open_signin') !== 'false'; // default: open
}

export function setOpenSignin(open: boolean): void {
  writeSetting('open_signin', open ? 'true' : 'false');
}

// --- API key (for external automation; encrypted at rest) ---
export const getApiKey = () => readSetting('api_key');
export const setApiKey = (key: string) => writeSetting('api_key', key);
export const isApiKeyConfigured = () => !!getApiKey();

// --- Optional read-only automation bridge ---
// Disabled by default even when an API key exists: exposing campaign decisions to
// an external consumer must be a separate, deliberate admin opt-in.
export const isAutomationBridgeEnabled = () =>
  readSetting('automation_bridge_enabled') === 'true';
export const setAutomationBridgeEnabled = (enabled: boolean) =>
  writeSetting('automation_bridge_enabled', enabled ? 'true' : 'false');

// --- Maintainerr hand-off (membership sync only; no handling/deletion calls) ---
export interface MaintainerrConfig {
  requireMassApproval?: boolean;
  ratingProtection?: RatingProtectionConfig;
  url: string;
  movieCollectionId: number | null;
  showCollectionId: number | null;
  movieCollectionIds: number[];
  showCollectionIds: number[];
  watchAgeDays: number;
  observationDays: number;
  automaticRules: MaintainerrAutomaticRules;
  enabled: boolean;
}

export function getMaintainerrConfig(): MaintainerrConfig {
  const storedObservationDays = Number(readSetting('maintainerr_observation_days'));
  const observationDays = Number.isInteger(storedObservationDays) && storedObservationDays >= 1 &&
    storedObservationDays <= 365 ? storedObservationDays : 30;
  let automaticRules = defaultMaintainerrRules(observationDays);
  try {
    const stored = readSetting('maintainerr_automatic_rules');
    if (stored) automaticRules = mergeMaintainerrRules(JSON.parse(stored), automaticRules);
  } catch {
    // Corrupt configuration must not enable automatic hand-offs unexpectedly.
    automaticRules.movie.requesterEnabled = automaticRules.movie.globalEnabled = false;
    automaticRules.show.requesterEnabled = automaticRules.show.globalEnabled = false;
  }
  const positiveId = (value: string | null) => {
    const id = Number(value);
    return Number.isSafeInteger(id) && id > 0 ? id : null;
  };
  const collectionIds = (kind: 'movie' | 'show') => {
    const legacy = positiveId(readSetting(`maintainerr_${kind}_collection_id`));
    const raw = readSetting(`maintainerr_${kind}_collection_ids`);
    if (raw !== null) {
      try {
        const ids: unknown = JSON.parse(raw);
        if (Array.isArray(ids) && ids.every((id) => Number.isSafeInteger(id) && id > 0)) {
          return [...new Set(ids)] as number[];
        }
      } catch { /* Invalid target configuration must not select extra collections. */ }
      return [];
    }
    return legacy === null ? [] : [legacy];
  };
  return {
    url: readSetting('maintainerr_url') ?? '',
    requireMassApproval: readSetting('maintainerr_require_mass_approval') !== 'false',
    ratingProtection: (() => {
      try { return mergeRatingProtection(JSON.parse(readSetting('maintainerr_rating_protection') ?? '{}')); }
      catch { return defaultRatingProtection(); }
    })(),
    movieCollectionId: positiveId(readSetting('maintainerr_movie_collection_id')),
    showCollectionId: positiveId(readSetting('maintainerr_show_collection_id')),
    movieCollectionIds: collectionIds('movie'),
    showCollectionIds: collectionIds('show'),
    watchAgeDays: (() => {
      const days = Number(readSetting('maintainerr_watch_age_days'));
      return Number.isInteger(days) && days >= 1 && days <= 3650 ? days : 180;
    })(),
    observationDays,
    enabled: readSetting('maintainerr_enabled') === 'true',
    automaticRules,
  };
}

export function setMaintainerrConfig(
  config: Omit<MaintainerrConfig, 'observationDays' | 'automaticRules' | 'movieCollectionIds' | 'showCollectionIds'> & {
    movieCollectionIds?: number[];
    showCollectionIds?: number[];
    observationDays?: number;
    automaticRules?: MaintainerrAutomaticRules;
  }
): void {
  const url = config.url.trim().replace(/\/$/, '');
  const previous = getMaintainerrConfig();
  const requireMassApproval = config.requireMassApproval ?? previous.requireMassApproval ?? true;
  if (typeof requireMassApproval !== 'boolean') throw new Error('Maintainerr mass approval must be a boolean.');
  const ratingProtection = mergeRatingProtection(config.ratingProtection ?? previous.ratingProtection ?? {});
  const movieCollectionIds = config.movieCollectionIds ?? (config.movieCollectionId === null ? [] : [config.movieCollectionId]);
  const showCollectionIds = config.showCollectionIds ?? (config.showCollectionId === null ? [] : [config.showCollectionId]);
  const ids = [...movieCollectionIds, ...showCollectionIds];
  if (ids.length > 200 || ids.some((id) => !Number.isSafeInteger(id) || id <= 0) || new Set(ids).size !== ids.length) {
    throw new Error('Maintainerr collection selections must contain unique positive IDs (maximum 200).');
  }
  const observationDays = config.observationDays ?? previous.observationDays;
  const fallbackRules = observationDays !== previous.observationDays
    ? {
        movie: { ...previous.automaticRules.movie, observationDays },
        show: { ...previous.automaticRules.show, observationDays },
      }
    : previous.automaticRules;
  const automaticRules = config.automaticRules === undefined
    ? fallbackRules : mergeMaintainerrRules(config.automaticRules, fallbackRules);
  const previousUrl = previous.url;
  // Collection ids are local to one Maintainerr instance. Refuse to forget
  // remote memberships: disable + run the job once to remove them before moving.
  if (
    previousUrl && previousUrl !== url &&
    (Object.values(getMaintainerrManagedItems()).some((ids) => ids.length > 0) ||
      pendingMemberships(previousUrl).length > 0)
  ) {
    throw new Error(
      'Disable the Maintainerr hand-off and run its job once before changing the URL.'
    );
  }
  writeSetting('maintainerr_url', url);
  writeSetting('maintainerr_movie_collection_id', movieCollectionIds[0]?.toString() ?? '');
  writeSetting('maintainerr_show_collection_id', showCollectionIds[0]?.toString() ?? '');
  writeSetting('maintainerr_movie_collection_ids', JSON.stringify(movieCollectionIds));
  writeSetting('maintainerr_show_collection_ids', JSON.stringify(showCollectionIds));
  writeSetting('maintainerr_watch_age_days', String(config.watchAgeDays));
  writeSetting('maintainerr_observation_days', String(observationDays));
  writeSetting('maintainerr_enabled', config.enabled ? 'true' : 'false');
  writeSetting('maintainerr_require_mass_approval', String(requireMassApproval));
  writeSetting('maintainerr_automatic_rules', JSON.stringify(automaticRules));
  writeSetting('maintainerr_rating_protection', JSON.stringify(ratingProtection));
  const changedKinds = (['movie', 'show'] as const).filter((kind) =>
    JSON.stringify(previous.automaticRules[kind]) !== JSON.stringify(automaticRules[kind]));
  if (changedKinds.length > 0) resetMaintainerrRuleTracking(changedKinds);
  if (
    previous.url !== url ||
    JSON.stringify(previous.movieCollectionIds) !== JSON.stringify(movieCollectionIds) ||
    JSON.stringify(previous.showCollectionIds) !== JSON.stringify(showCollectionIds) ||
    previous.watchAgeDays !== config.watchAgeDays ||
    previous.observationDays !== observationDays ||
    previous.enabled !== config.enabled || previous.requireMassApproval !== requireMassApproval || changedKinds.length > 0 ||
    JSON.stringify(previous.ratingProtection) !== JSON.stringify(ratingProtection)
  ) {
    deleteSetting('maintainerr_safety_state');
  }
}

export const isMaintainerrConfigured = () => {
  const config = getMaintainerrConfig();
  return config.enabled && !!config.url &&
    (config.movieCollectionIds.length > 0 || config.showCollectionIds.length > 0);
};

/** Membership ids owned by Keeparr, keyed by Maintainerr collection id. */
export function getMaintainerrManagedItems(): Record<string, string[]> {
  const raw = readSetting('maintainerr_managed_items');
  if (!raw) return {};
  try {
    const value = JSON.parse(raw) as unknown;
    if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .filter(([, ids]) => Array.isArray(ids))
        .map(([id, ids]) => [id, (ids as unknown[]).map(String)])
    );
  } catch {
    return {};
  }
}

export function setMaintainerrManagedItems(items: Record<string, string[]>): void {
  writeSetting('maintainerr_managed_items', JSON.stringify(items));
}

interface MaintainerrSafetyState {
  approvedPlanHash: string | null;
  approvedReadds: Record<string, string[]>;
}

function getMaintainerrSafetyState(): MaintainerrSafetyState {
  const raw = readSetting('maintainerr_safety_state');
  if (!raw) return { approvedPlanHash: null, approvedReadds: {} };
  try {
    const value = JSON.parse(raw) as Record<string, unknown>;
    const approvedReadds = value.approvedReadds && typeof value.approvedReadds === 'object'
      ? Object.fromEntries(
          Object.entries(value.approvedReadds as Record<string, unknown>)
            .filter(([, ids]) => Array.isArray(ids))
            .map(([id, ids]) => [id, [...new Set((ids as unknown[]).map(String))]])
        )
      : {};
    return {
      approvedPlanHash: typeof value.approvedPlanHash === 'string'
        ? value.approvedPlanHash
        : null,
      approvedReadds,
    };
  } catch {
    return { approvedPlanHash: null, approvedReadds: {} };
  }
}

function setMaintainerrSafetyState(state: MaintainerrSafetyState): void {
  if (!state.approvedPlanHash && Object.keys(state.approvedReadds).length === 0) {
    deleteSetting('maintainerr_safety_state');
    return;
  }
  writeSetting('maintainerr_safety_state', JSON.stringify(state));
}

export function getMaintainerrApprovedPlanHash(): string | null {
  return getMaintainerrSafetyState().approvedPlanHash;
}

export function clearMaintainerrPlanApproval(): void {
  const state = getMaintainerrSafetyState();
  setMaintainerrSafetyState({ ...state, approvedPlanHash: null });
}

export function approveMaintainerrPlan(hash: string): void {
  const state = getMaintainerrSafetyState();
  setMaintainerrSafetyState({ ...state, approvedPlanHash: hash });
}

export function consumeMaintainerrPlanApproval(hash: string): boolean {
  const state = getMaintainerrSafetyState();
  if (state.approvedPlanHash !== hash) return false;
  setMaintainerrSafetyState({ ...state, approvedPlanHash: null });
  return true;
}

export function isMaintainerrReaddApproved(collectionId: number, ratingKey: string): boolean {
  return getMaintainerrSafetyState().approvedReadds[String(collectionId)]?.includes(ratingKey) ?? false;
}

export function getMaintainerrApprovedReadds(): Record<string, string[]> {
  return getMaintainerrSafetyState().approvedReadds;
}

export function approveMaintainerrReadd(collectionId: number, ratingKey: string): void {
  const state = getMaintainerrSafetyState();
  const key = String(collectionId);
  const ids = new Set(state.approvedReadds[key] ?? []);
  ids.add(ratingKey);
  setMaintainerrSafetyState({
    ...state,
    approvedReadds: { ...state.approvedReadds, [key]: [...ids].sort() },
  });
}

export function consumeMaintainerrReaddApproval(
  collectionId: number,
  ratingKey: string
): boolean {
  const state = getMaintainerrSafetyState();
  const key = String(collectionId);
  const ids = new Set(state.approvedReadds[key] ?? []);
  if (!ids.delete(ratingKey)) return false;
  const approvedReadds = { ...state.approvedReadds };
  if (ids.size > 0) approvedReadds[key] = [...ids].sort();
  else delete approvedReadds[key];
  setMaintainerrSafetyState({ ...state, approvedReadds });
  return true;
}

// --- Backups ---
/** How many backup files to keep (oldest pruned first). */
export function getBackupRetention(): number {
  const n = Number(readSetting('backup_retention'));
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : DEFAULT_BACKUP_RETENTION;
}

export function setBackupRetention(n: number): void {
  writeSetting('backup_retention', String(Math.max(1, Math.floor(n))));
}

// --- Local demo (set only by the dev seed; synthetic storage capacity) ---
export function getDevStorageTotal(): number | null {
  const v = Number(readSetting('dev_storage_total'));
  return Number.isFinite(v) && v > 0 ? v : null;
}

// --- Branding ---
export function getAppTitle(): string {
  const t = readSetting('app_title');
  return t && t.trim() ? t.trim() : 'Keeparr';
}

export function setAppTitle(title: string): void {
  writeSetting('app_title', title.trim());
}
