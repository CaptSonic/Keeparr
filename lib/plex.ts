import { fetchJson } from './http';
import { integrationRequestUrl, normalizeIntegrationBase } from './integration-url';
import { mapConcurrent } from './concurrency';
import { performance } from 'node:perf_hooks';
import type { CollectionReadDiagnostics } from './collection-diagnostics';
import { getPlexClientId } from './settings';
import { getPlexCollectionConcurrency } from './config';

/**
 * Plex client: the plex.tv PIN OAuth flow (login + identity + server-access
 * checks) and the Plex Media Server read API (libraries, items, size-on-disk).
 * Node-only (used from route handlers + the sync engine with runtime 'nodejs').
 *
 * API details verified against Overseerr/python-plexapi — see CLAUDE.md.
 */

export const PLEX_PRODUCT = 'Keeparr';
export const PLEX_VERSION = '1.0.0';
const PLEX_TV = 'https://plex.tv';

/** Stable X-Plex-Client-Identifier, generated once and persisted in settings. */
export function getClientId(): string {
  return getPlexClientId();
}

function plexHeaders(extra: Record<string, string> = {}): Record<string, string> {
  return {
    Accept: 'application/json',
    'X-Plex-Product': PLEX_PRODUCT,
    'X-Plex-Version': PLEX_VERSION,
    'X-Plex-Client-Identifier': getClientId(),
    ...extra,
  };
}

// ---------------------------------------------------------------------------
// plex.tv PIN OAuth
// ---------------------------------------------------------------------------

export interface PlexPin {
  id: number;
  code: string;
  authToken: string | null;
}

/** Create a strong PIN. Returns { id, code, authToken: null }. */
export async function createPin(): Promise<PlexPin> {
  const data = await fetchJson<PlexPin>(`${PLEX_TV}/api/v2/pins?strong=true`, {
    method: 'POST',
    headers: plexHeaders(),
    label: 'Plex createPin',
  });
  return { id: data.id, code: data.code, authToken: data.authToken ?? null };
}

/** Build the app.plex.tv auth URL the user is sent to (popup or redirect). */
export function buildAuthUrl(code: string, forwardUrl?: string): string {
  const params = new URLSearchParams();
  params.set('clientID', getClientId());
  params.set('code', code);
  params.set('context[device][product]', PLEX_PRODUCT);
  if (forwardUrl) params.set('forwardUrl', forwardUrl);
  return `https://app.plex.tv/auth#?${params.toString()}`;
}

/** Poll a PIN. Returns the user's plex.tv token once authorized, else null. */
export async function checkPin(id: number): Promise<string | null> {
  const data = await fetchJson<{ authToken: string | null }>(
    `${PLEX_TV}/api/v2/pins/${id}`,
    { headers: plexHeaders(), label: 'Plex checkPin' }
  );
  return data.authToken ?? null;
}

export interface PlexAccount {
  id: string; // numeric account id (as string for our id space)
  uuid: string;
  username: string | null;
  email: string | null;
  title: string | null;
  thumb: string | null;
}

/** Resolve the authenticated user's identity from their token. */
export async function getPlexAccount(userToken: string): Promise<PlexAccount> {
  const d = await fetchJson<Record<string, unknown>>(`${PLEX_TV}/api/v2/user`, {
    headers: plexHeaders({ 'X-Plex-Token': userToken }),
    label: 'Plex account',
  });
  return {
    id: String(d.id),
    uuid: String(d.uuid ?? ''),
    username: (d.username as string) ?? null,
    email: (d.email as string) ?? null,
    title: (d.title as string) ?? null,
    thumb: (d.thumb as string) ?? null,
  };
}

export interface PlexResource {
  name: string;
  clientIdentifier: string; // == server machineIdentifier
  provides: string;
  accessToken: string | null;
  owned: boolean;
  connections: ServerConnection[];
}

export interface ServerConnection {
  uri: string; // the https://<dashed-ip>.<hash>.plex.direct:port URL
  local: boolean;
  relay: boolean;
  address: string; // raw host/IP Plex advertises (LAN IP for local connections)
  port: number;
  protocol: string; // 'http' | 'https'
}

/**
 * The URL discovery should actually connect to. For a LAN-local connection,
 * prefer the raw `http://<ip>:<port>` — it's reliably reachable from inside a
 * Docker container, unlike the `.plex.direct` `uri`, which needs public DNS +
 * HTTPS cert validation and typically fails from a bridge network. Remote/relay
 * connections keep the `.plex.direct` uri (that's the only routable option).
 */
export function plexConnectUrl(c: ServerConnection): string {
  if (c.local && c.address && c.port) return `http://${c.address}:${c.port}`;
  return c.uri;
}

/** Extract an IPv4 from a connection URI host. plex.direct encodes the IP with
 *  dashes ("172-18-0-1.<hash>.plex.direct"); it may also be a raw IP. */
function ipv4FromUri(uri: string): string | null {
  let host: string;
  try {
    host = new URL(uri).hostname;
  } catch {
    return null;
  }
  const first = host.split('.')[0];
  if (/^\d{1,3}-\d{1,3}-\d{1,3}-\d{1,3}$/.test(first)) return first.replace(/-/g, '.');
  if (/^\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)) return host;
  return null;
}

/** Docker's default address pool (172.16.0.0/12). When Plex runs in Docker it
 *  advertises a "local" connection for every bridge network — none reachable
 *  from another container — so these are noise. */
function isDockerBridge(ip: string): boolean {
  const p = ip.split('.').map(Number);
  return p[0] === 172 && p[1] >= 16 && p[1] <= 31;
}

/** Best connection first: LAN-local, then remote (WAN), then relay last. */
function connRank(c: ServerConnection): number {
  if (c.relay) return 2;
  return c.local ? 0 : 1;
}

/**
 * Trim a server's advertised connections to the useful ones for the discovery
 * UI: drop Docker-bridge addresses and order LAN → WAN → relay. Never returns
 * empty — falls back to all connections if filtering would remove everything.
 */
export function usefulServerConnections(
  connections: ServerConnection[]
): ServerConnection[] {
  const useful = connections.filter((c) => {
    const ip = ipv4FromUri(c.uri);
    return !(ip && isDockerBridge(ip));
  });
  return (useful.length ? useful : connections)
    .slice()
    .sort((a, b) => connRank(a) - connRank(b));
}

/** List servers/resources available to a token (admin discovers their server). */
export async function getResources(userToken: string): Promise<PlexResource[]> {
  const arr = await fetchJson<Record<string, unknown>[]>(
    `${PLEX_TV}/api/v2/resources?includeHttps=1`,
    { headers: plexHeaders({ 'X-Plex-Token': userToken }), label: 'Plex getResources' }
  );
  return arr
    .filter((r) => String(r.provides ?? '').includes('server'))
    .map((r) => ({
      name: String(r.name ?? ''),
      clientIdentifier: String(r.clientIdentifier ?? ''),
      provides: String(r.provides ?? ''),
      accessToken: (r.accessToken as string) ?? null,
      owned: r.owned === true,
      connections: Array.isArray(r.connections)
        ? (r.connections as Record<string, unknown>[]).map((c) => ({
            uri: String(c.uri ?? ''),
            local: c.local === true,
            relay: c.relay === true,
            address: String(c.address ?? ''),
            port: Number(c.port) || 0,
            protocol: String(c.protocol ?? 'http'),
          }))
        : [],
    }));
}

/**
 * Parse the XML from `GET /api/users` into a list of shared users, each with
 * the set of server machineIdentifiers they can access. Exported for testing.
 * The XML shape is:
 *   <MediaContainer><User id="123" ...><Server machineIdentifier="ABC"/></User>...
 */
export interface SharedUser {
  id: string;
  username: string | null;
  email: string | null;
  thumb: string | null;
  machineIds: string[];
}

export function parseSharedUsers(xml: string): SharedUser[] {
  const users: SharedUser[] = [];
  const attr = (attrs: string, name: string): string | null => {
    const m = new RegExp(`\\b${name}="([^"]*)"`).exec(attrs);
    return m ? m[1] : null;
  };
  // Split into <User ...>...</User> blocks (and self-closing <User .../>).
  const userRe = /<User\b([^>]*)>([\s\S]*?)<\/User>|<User\b([^>]*)\/>/g;
  let m: RegExpExecArray | null;
  while ((m = userRe.exec(xml)) !== null) {
    const attrs = m[1] ?? m[3] ?? '';
    const body = m[2] ?? '';
    const idMatch = /\bid="(\d+)"/.exec(attrs);
    if (!idMatch) continue;
    const machineIds: string[] = [];
    const serverRe = /machineIdentifier="([^"]+)"/g;
    let s: RegExpExecArray | null;
    while ((s = serverRe.exec(body)) !== null) machineIds.push(s[1]);
    users.push({
      id: idMatch[1],
      username: attr(attrs, 'username') ?? attr(attrs, 'title'),
      email: attr(attrs, 'email'),
      thumb: attr(attrs, 'thumb'),
      machineIds,
    });
  }
  return users;
}

/** Fetch the owner's shared users who can access `machineId` (for importing). */
export async function getSharedUsers(
  adminToken: string,
  machineId: string
): Promise<SharedUser[]> {
  const res = await fetch(integrationRequestUrl(`${PLEX_TV}/api/users`).href, {
    redirect: 'error',
    headers: {
      'X-Plex-Token': adminToken,
      'X-Plex-Client-Identifier': getClientId(),
      'X-Plex-Product': PLEX_PRODUCT,
    },
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`Plex getSharedUsers failed: ${res.status}`);
  const shared = parseSharedUsers(await res.text());
  return shared.filter((u) => u.machineIds.includes(machineId));
}

/**
 * Does `userPlexId` have access to the server identified by `machineId`?
 * The owner (adminPlexId) always has access. Shared users are looked up via the
 * admin token's friends list. `/api/users` returns XML, parsed by parseSharedUsers.
 */
export async function checkServerAccess(params: {
  adminToken: string;
  machineId: string;
  userPlexId: string;
  adminPlexId: string;
}): Promise<boolean> {
  if (params.userPlexId === params.adminPlexId) return true;
  const res = await fetch(integrationRequestUrl(`${PLEX_TV}/api/users`).href, {
    redirect: 'error',
    headers: {
      'X-Plex-Token': params.adminToken,
      'X-Plex-Client-Identifier': getClientId(),
      'X-Plex-Product': PLEX_PRODUCT,
    },
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`Plex checkServerAccess failed: ${res.status}`);
  const xml = await res.text();
  const shared = parseSharedUsers(xml);
  const entry = shared.find((u) => u.id === params.userPlexId);
  return !!entry && entry.machineIds.includes(params.machineId);
}

// ---------------------------------------------------------------------------
// Plex Media Server (PMS) read API
// ---------------------------------------------------------------------------

function pmsUrl(baseUrl: string, path: string, token: string): string {
  const base = new URL(normalizeIntegrationBase(baseUrl));
  const u = new URL(path, base);
  if (u.origin !== base.origin) throw new Error('Invalid Plex API path');
  u.searchParams.set('X-Plex-Token', token);
  return u.toString();
}

async function pmsGet<T = unknown>(
  baseUrl: string,
  path: string,
  token: string
): Promise<T> {
  // Plex serves its web-app HTML at `/` when the token is missing/invalid, so we
  // rely on fetchJson to reject non-JSON with a clear message rather than letting
  // JSON.parse throw a cryptic "Unexpected token '<'".
  return fetchJson<T>(pmsUrl(baseUrl, path, token), { label: `PMS ${path}` });
}

/**
 * Get the server's machineIdentifier (and friendly name). Tries `/` first (gives
 * the friendly name but needs a valid token); on failure falls back to the
 * unauthenticated `/identity` endpoint so a manual reachability test works before
 * a server token has been saved.
 */
export async function getServerIdentity(
  baseUrl: string,
  token: string
): Promise<{ machineIdentifier: string; friendlyName: string }> {
  try {
    const d = await pmsGet<{
      MediaContainer: { machineIdentifier: string; friendlyName?: string };
    }>(baseUrl, '/', token);
    return {
      machineIdentifier: d.MediaContainer.machineIdentifier,
      friendlyName: d.MediaContainer.friendlyName ?? 'Plex server',
    };
  } catch {
    const d = await pmsGet<{ MediaContainer: { machineIdentifier: string } }>(
      baseUrl,
      '/identity',
      token
    );
    return {
      machineIdentifier: d.MediaContainer.machineIdentifier,
      friendlyName: 'Plex server',
    };
  }
}

export interface PlexSection {
  key: string; // section id
  type: string; // 'movie' | 'show' | ...
  title: string;
  /** On-disk folder(s) backing this library (Plex server-side paths). */
  Location?: { id: number; path: string }[];
}

export async function getSections(
  baseUrl: string,
  token: string
): Promise<PlexSection[]> {
  const d = await pmsGet<{
    MediaContainer: { Directory?: PlexSection[] };
  }>(baseUrl, '/library/sections', token);
  return d.MediaContainer.Directory ?? [];
}

/** Raw Plex metadata node (loosely typed; we read only what we need). */
export interface PlexMetadata {
  ratingKey: string;
  title: string;
  year?: number;
  thumb?: string;
  addedAt?: number;
  type?: string;
  librarySectionID?: string | number;
  parentRatingKey?: string;
  grandparentRatingKey?: string;
  parentIndex?: number;
  index?: number;
  /** Legacy single-guid string (older agents), e.g.
   *  "com.plexapp.agents.thetvdb://376459?lang=en". The modern agent uses Guid[]. */
  guid?: string;
  Guid?: { id: string }[];
  /** Plex retains trash metadata and may serialize this epoch as a number or
   * string depending on the endpoint/version. */
  deletedAt?: number | string;
  Media?: {
    Part?: {
      id?: number;
      file?: string;
      size?: number;
      exists?: boolean | number | string;
    }[];
  }[];
}

/** Whether Plex reports at least one usable file part on a metadata node. Missing
 * `exists` means available unless the metadata itself is marked deleted. Plex
 * serializes unavailable flags as booleans, numbers, or strings across endpoints. */
export function hasExistingPart(node: PlexMetadata): boolean {
  if (node.deletedAt !== undefined && node.deletedAt !== null &&
      node.deletedAt !== 0 && node.deletedAt !== '0' && node.deletedAt !== '') {
    return false;
  }
  return (node.Media ?? []).some((media) =>
    (media.Part ?? []).some((part) => {
      const exists = typeof part.exists === 'string'
        ? part.exists.trim().toLowerCase()
        : part.exists;
      return exists !== false && exists !== 0 && exists !== '0' && exists !== 'false';
    })
  );
}

/** Resolve a single metadata id. A genuine 404 means gone; every other upstream
 * failure is propagated so automation can fail closed instead of guessing. */
export async function getMetadataIfPresent(
  baseUrl: string,
  token: string,
  ratingKey: string
): Promise<PlexMetadata | null> {
  const path = `/library/metadata/${encodeURIComponent(ratingKey)}`;
  const response = await fetch(pmsUrl(baseUrl, path, token), {
    redirect: 'error',
    headers: { Accept: 'application/json' },
    signal: AbortSignal.timeout(15_000),
  });
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`PMS ${path} → HTTP ${response.status}`);
  const contentType = (response.headers.get('content-type') ?? '').toLowerCase();
  if (!contentType.includes('json')) {
    throw new Error(`PMS ${path} returned a non-JSON response (HTTP ${response.status})`);
  }
  const body = (await response.json()) as {
    MediaContainer?: { Metadata?: PlexMetadata[] };
  };
  if (!body.MediaContainer ||
      (body.MediaContainer.Metadata !== undefined &&
       !Array.isArray(body.MediaContainer.Metadata))) {
    throw new Error(`PMS ${path} returned invalid metadata.`);
  }
  return body.MediaContainer.Metadata?.[0] ?? null;
}

/** Sum Part.size across all Media versions of one metadata node (bytes). */
export function sumPartSizes(node: PlexMetadata): number {
  let total = 0;
  for (const media of node.Media ?? []) {
    for (const part of media.Part ?? []) {
      total += part.size ?? 0;
    }
  }
  return total;
}

/**
 * Sum the on-disk size across episode/movie nodes (bytes), counting each
 * physical file ONCE. Plex reports the full file size on every episode that
 * shares a multi-episode file, so a naive per-leaf sum massively overcounts a
 * show packed several-episodes-per-file. We dedupe by Part.file (falling back to
 * Part.id); parts with neither are summed as-is (can't dedupe, don't drop).
 */
export function sumLeafSizes(nodes: PlexMetadata[]): number {
  const seenFiles = new Set<string | number>();
  let total = 0;
  for (const node of nodes) {
    for (const media of node.Media ?? []) {
      for (const part of media.Part ?? []) {
        const key = part.file ?? part.id;
        if (key != null) {
          if (seenFiles.has(key)) continue;
          seenFiles.add(key);
        }
        total += part.size ?? 0;
      }
    }
  }
  return total;
}

/**
 * Extract tmdb/tvdb ids from a node, as comma-joined lists (or null). A single
 * Plex item can legitimately carry MULTIPLE tvdb/tmdb ids in its `Guid[]` (e.g.
 * a show merged across two TheTVDB entries) — and Sonarr/Radarr may key on any
 * of them, so we keep them ALL. Keeping only one (the old behavior took the last)
 * meant items matched the wrong id and showed up as unmatched even though the
 * right id was right there. Falls back to the legacy single-`guid` string used by
 * older agents (`com.plexapp.agents.thetvdb://376459`) when the modern array is
 * absent. The stored value may be a CSV like "376459,407505"; `ratingKeysByGuid`
 * splits it so any id matches.
 */
export function extractGuids(node: PlexMetadata): {
  tmdb: string | null;
  tvdb: string | null;
  imdb: string | null;
} {
  const tmdb = new Set<string>();
  const tvdb = new Set<string>();
  const imdb = new Set<string>();
  for (const g of node.Guid ?? []) {
    if (g.id?.startsWith('tmdb://')) tmdb.add(g.id.slice('tmdb://'.length));
    else if (g.id?.startsWith('tvdb://')) tvdb.add(g.id.slice('tvdb://'.length));
    else if (g.id?.startsWith('imdb://')) imdb.add(g.id.slice('imdb://'.length));
  }
  // Legacy-agent fallback: the external id is inline in the single `guid` string.
  // `thetvdb` contains "tvdb" / `themoviedb` is the tmdb agent — match either form.
  if (node.guid) {
    if (tvdb.size === 0) {
      const m = /(?:thetvdb|tvdb):\/\/(\d+)/i.exec(node.guid);
      if (m) tvdb.add(m[1]);
    }
    if (tmdb.size === 0) {
      const m = /(?:themoviedb|tmdb):\/\/(\d+)/i.exec(node.guid);
      if (m) tmdb.add(m[1]);
    }
    if (imdb.size === 0) {
      const m = /imdb:\/\/(tt\d+)/i.exec(node.guid);
      if (m) imdb.add(m[1]);
    }
  }
  return {
    tmdb: tmdb.size ? [...tmdb].join(',') : null,
    tvdb: tvdb.size ? [...tvdb].join(',') : null,
    imdb: imdb.size ? [...imdb].join(',') : null,
  };
}

/**
 * Page through all items in a section. type 1=movie, 2=show. Movies include
 * Media/Part inline; shows do not (use getAllLeaves for their size).
 */
export async function getSectionItems(
  baseUrl: string,
  token: string,
  sectionId: string,
  type: 1 | 2,
  pageSize = 200
): Promise<PlexMetadata[]> {
  const out: PlexMetadata[] = [];
  let start = 0;
  for (;;) {
    const path = `/library/sections/${sectionId}/all?type=${type}&includeGuids=1&X-Plex-Container-Start=${start}&X-Plex-Container-Size=${pageSize}`;
    const d = await pmsGet<{
      MediaContainer: { totalSize?: number; size?: number; Metadata?: PlexMetadata[] };
    }>(baseUrl, path, token);
    const batch = d.MediaContainer.Metadata ?? [];
    out.push(...batch);
    const total = d.MediaContainer.totalSize ?? batch.length;
    start += batch.length;
    if (batch.length === 0 || start >= total) break;
  }
  return out;
}

/** Read actual collection membership, including smart collections, without
 * relying on movie tags (which do not describe smart collection membership). */
/** Read one explicitly linked Plex collection. Incomplete data cannot prove absence. */
export async function plexCollectionHasMember(
  baseUrl: string, token: string, collectionId: string, sectionId: string, ratingKey: string,
): Promise<boolean> {
  const root = `/library/metadata/${encodeURIComponent(collectionId)}`;
  const metadata = await pmsGet<{ MediaContainer?: { librarySectionID?: string | number; Metadata?: Array<{
    ratingKey?: string | number; type?: string; librarySectionID?: string | number; childCount?: number;
  }> } }>(baseUrl, root, token);
  const rows = metadata.MediaContainer?.Metadata;
  const collection = rows?.[0];
  if (!Array.isArray(rows) || rows.length !== 1 || !collection || collection.type !== 'collection' ||
      String(collection.ratingKey) !== collectionId ||
      String(collection.librarySectionID ?? metadata.MediaContainer?.librarySectionID) !== sectionId) {
    throw new Error('Plex collection identity could not be verified.');
  }
  const path = `/library/collections/${encodeURIComponent(collectionId)}/children`;
  const seen = new Set<string>();
  let expectedTotal: number | undefined;
  for (let page = 0; page < 100; page++) {
    const offset = seen.size;
    const { MediaContainer: container } = await pmsGet<{ MediaContainer?: {
      size?: number; totalSize?: number; offset?: number; Metadata?: Array<{ ratingKey?: string | number }>;
    } }>(baseUrl, `${path}?X-Plex-Container-Start=${offset}&X-Plex-Container-Size=200`, token);
    const batch = container?.Metadata === undefined ? [] : container.Metadata;
    const total = container?.totalSize ?? collection.childCount;
    if (!container || !Array.isArray(batch) || typeof total !== 'number' || !Number.isSafeInteger(total) || total < offset + batch.length ||
        (container.size !== undefined && container.size !== batch.length) ||
        (container.offset !== undefined && container.offset !== offset) ||
        (expectedTotal !== undefined && expectedTotal !== total)) {
      throw new Error('Plex returned incomplete collection membership.');
    }
    expectedTotal = total;
    for (const member of batch) {
      const id = String(member?.ratingKey ?? '');
      if (!/^\d+$/.test(id) || seen.has(id)) throw new Error('Plex returned invalid collection membership.');
      seen.add(id);
    }
    if (seen.size === total) return seen.has(ratingKey);
    if (batch.length === 0) break;
  }
  throw new Error('Plex returned incomplete collection membership.');
}

export async function getMovieCollections(
  baseUrl: string, token: string, sectionId: string, diagnostics?: CollectionReadDiagnostics,
  excludedTitles: readonly string[] = [],
): Promise<string[][]> {
  const concurrency = getPlexCollectionConcurrency();
  let activeRequests = 0;
  if (diagnostics) {
    diagnostics.concurrency = concurrency;
    diagnostics.peakRequests ??= 0;
  }
  type CollectionRow = {
    ratingKey: string | number;
    key?: string;
    title?: string;
    Label?: { tag: string }[];
  };
  async function pages(
    path: string, category: 'listingRequests' | 'metadataRequests' | 'memberRequests',
    count?: { requests: number; metadataMs: number; memberMs: number }
  ): Promise<CollectionRow[]> {
    const rows: CollectionRow[] = [];
    for (;;) {
      if (diagnostics) {
        diagnostics.requests++;
        diagnostics[category]++;
      }
      if (count) count.requests++;
      type Page = {
        MediaContainer: { totalSize?: number; Metadata?: CollectionRow[]; Directory?: CollectionRow[] };
      };
      // Plex treats optional elements as a request, not a guarantee. Never
      // interpret a missing Label element as an empty label list here.
      const optional = category === 'listingRequests' ? '&includeOptionalElements=Label' : '';
      // Membership protection needs every ratingKey, not playback or display
      // metadata. Reduce only child payloads, never rows, IDs, labels or totals.
      // These are serialization hints: unsupported hints may be ignored by PMS.
      const memberOptions = category === 'memberRequests'
        ? '&excludeElements=Media,Genre,Country,Guid,Rating,Collection,Director,Writer,Role,Producer,Similar,Style,Mood,Format&excludeFields=summary,tagline'
        : '';
      const started = performance.now();
      let data: Page;
      activeRequests++;
      if (diagnostics) diagnostics.peakRequests = Math.max(diagnostics.peakRequests ?? 0, activeRequests);
      try {
        data = await pmsGet<Page>(baseUrl,
          `${path}?X-Plex-Container-Start=${rows.length}&X-Plex-Container-Size=200${optional}${memberOptions}`, token);
      } finally {
        activeRequests--;
        const durationMs = Math.round(performance.now() - started);
        const timing = category === 'listingRequests' ? 'listingMs' :
          category === 'metadataRequests' ? 'metadataMs' : 'memberMs';
        if (diagnostics) diagnostics[timing] += durationMs;
        if (count && timing !== 'listingMs') count[timing] += durationMs;
      }
      const container = data.MediaContainer;
      if (!container || (container.Metadata !== undefined && !Array.isArray(container.Metadata)) ||
          (container.Directory !== undefined && !Array.isArray(container.Directory))) {
        throw new Error('Plex returned invalid collection inventory.');
      }
      const batch = container.Metadata ?? container.Directory ?? [];
      if (batch.some((row) => !row || !['string', 'number'].includes(typeof row.ratingKey) ||
          String(row.ratingKey).length === 0)) {
        throw new Error('Plex returned an invalid collection member.');
      }
      rows.push(...batch);
      if (container.totalSize !== undefined && rows.length < container.totalSize) {
        if (batch.length === 0) throw new Error('Plex returned incomplete collection inventory.');
      } else if (batch.length < 200 || container.totalSize !== undefined) {
        return rows;
      }
    }
  }
  const collections = await pages(`/library/sections/${encodeURIComponent(sectionId)}/collections`, 'listingRequests');
  if (diagnostics) diagnostics.collections += collections.length;
  const result = await mapConcurrent(collections, concurrency, async (collection) => {
    const started = performance.now();
    const count = { requests: 0, metadataMs: 0, memberMs: 0 };
    let memberPath: string | undefined;
    function record(members: number, ignored: boolean) {
      if (!diagnostics) return;
      diagnostics.members += members;
      if (ignored) diagnostics.ignoredCollections++;
      diagnostics.slowest.push({
        ratingKey: String(collection.ratingKey), title: collection.title ?? String(collection.ratingKey),
        durationMs: Math.round(performance.now() - started), requests: count.requests, members, ignored,
        metadataMs: count.metadataMs, memberMs: count.memberMs,
        memberPath,
      });
      diagnostics.slowest.sort((a, b) => b.durationMs - a.durationMs);
      diagnostics.slowest = diagnostics.slowest.slice(0, 5);
    }
    // Thematic "Based on ..." collections are not film-series protection groups.
    const isBasedOn = (title: string | undefined) => /^based\s+on(?:\s|$|[:\-–—])/i.test(title?.trim() ?? '');
    if (isBasedOn(collection.title) || (collection.title !== undefined && excludedTitles.includes(collection.title))) {
      record(0, true);
      return null;
    }
    // Collection listings do not always include labels. Read the collection
    // metadata in that case, rather than guessing ownership from its title.
    let labels = collection.Label;
    if (labels === undefined || (excludedTitles.length > 0 && collection.title === undefined)) {
      const metadata = await pages(`/library/metadata/${encodeURIComponent(String(collection.ratingKey))}`, 'metadataRequests', count);
      if (metadata.length !== 1 || String(metadata[0].ratingKey) !== String(collection.ratingKey)) {
        throw new Error('Plex returned invalid collection metadata.');
      }
      if (isBasedOn(metadata[0].title) || (metadata[0].title !== undefined && excludedTitles.includes(metadata[0].title))) {
        record(0, true);
        return null;
      }
      labels = metadata[0].Label ?? [];
    }
    if (!Array.isArray(labels) || labels.some((label) => !label || typeof label.tag !== 'string')) {
      throw new Error('Plex returned invalid collection labels.');
    }
    if (labels.some((label) => label.tag.toLowerCase().startsWith('agregarr'))) {
      record(0, true);
      return null;
    }
    const key = collection.key?.replace(/\/children$/, '') ??
      `/library/metadata/${encodeURIComponent(String(collection.ratingKey))}`;
    if (!/^\/library\/(?:collections|metadata)\/[^/?#]+$/.test(key)) {
      throw new Error('Plex returned an invalid collection key.');
    }
    memberPath = `${key}/children`;
    const members = await pages(memberPath, 'memberRequests', count);
    record(members.length, false);
    return members.map((member) => String(member.ratingKey));
  });
  return result.filter((group): group is string[] => group !== null);
}

/**
 * The most recently added items in a section (newest first), capped at `limit`.
 * Cheap alternative to a full scan — used by the Recently Added job to pick up
 * new titles between full scans. type 1=movie, 2=show.
 */
export async function getRecentlyAdded(
  baseUrl: string,
  token: string,
  sectionId: string,
  type: 1 | 2,
  limit = 50
): Promise<PlexMetadata[]> {
  const path = `/library/sections/${sectionId}/all?type=${type}&includeGuids=1&sort=addedAt:desc&X-Plex-Container-Start=0&X-Plex-Container-Size=${limit}`;
  const d = await pmsGet<{
    MediaContainer: { Metadata?: PlexMetadata[] };
  }>(baseUrl, path, token);
  return d.MediaContainer.Metadata ?? [];
}

/** All episodes of a show (every season), each with Media/Part for sizing. */
export async function getAllLeaves(
  baseUrl: string,
  token: string,
  showRatingKey: string
): Promise<PlexMetadata[]> {
  const d = await pmsGet<{
    MediaContainer: { Metadata?: PlexMetadata[] };
  }>(baseUrl, `/library/metadata/${showRatingKey}/allLeaves`, token);
  if (!d.MediaContainer || (d.MediaContainer.Metadata !== undefined && !Array.isArray(d.MediaContainer.Metadata))) {
    throw new Error('Invalid Plex episode inventory');
  }
  return d.MediaContainer.Metadata ?? [];
}

/** Ask Plex to rescan one library section after publishing/removing placeholders. */
export async function refreshPlexSection(
  baseUrl: string,
  token: string,
  sectionId: string
): Promise<void> {
  const path = `/library/sections/${encodeURIComponent(sectionId)}/refresh`;
  const response = await fetch(pmsUrl(baseUrl, path, token), {
    redirect: 'error',
    method: 'GET',
    headers: { Accept: 'application/json' },
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) throw new Error(`PMS ${path} → HTTP ${response.status}`);
}
