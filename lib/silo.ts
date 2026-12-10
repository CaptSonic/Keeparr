import { getDb } from './db';
import { getSiloProtection } from './settings';
import { tracearrSiloObservations } from './tracearr';

type Row = Record<string, unknown>;
type Connection = { url: string; apiKey: string };
const PAGE_SIZE = 200;

function object(value: unknown): Row {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid Silo response.');
  return value as Row;
}

function id(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || value.length > 512) throw new Error('Missing Silo media identity.');
  return value;
}

function parseIpv4(hostname: string): number[] | null {
  if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(hostname)) return null;
  const parts = hostname.split('.').map((p) => Number(p));
  return parts.every((n) => Number.isInteger(n) && n >= 0 && n <= 255) ? parts : null;
}

function isBlockedIpv4(parts: number[]): boolean {
  const [a, b] = parts;
  return a === 0 || // "this network"
    a === 10 || // private
    (a === 100 && b >= 64 && b <= 127) || // carrier-grade NAT
    a === 127 || // loopback
    (a === 169 && b === 254) || // link-local
    (a === 172 && b >= 16 && b <= 31) || // private
    (a === 192 && b === 168) || // private
    a >= 224; // multicast/reserved
}

function isBlockedIpv6(hostname: string): boolean {
  const normalized = hostname.toLowerCase();
  return normalized === '::1' || // loopback
    normalized.startsWith('fe80:') || // link-local
    normalized.startsWith('fc') || normalized.startsWith('fd') || // unique local
    normalized === '::ffff:127.0.0.1' || normalized === '::ffff:7f00:1';
}

function assertSafeSiloHost(hostname: string): void {
  const host = hostname.toLowerCase();
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) {
    throw new Error('Invalid Silo URL.');
  }

  const ipv4 = parseIpv4(host);
  if (ipv4 && isBlockedIpv4(ipv4)) throw new Error('Invalid Silo URL.');

  if (host.includes(':') && isBlockedIpv6(host)) throw new Error('Invalid Silo URL.');
}

export function normalizeSiloUrl(value: string): string {
  const url = new URL(value.trim());
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error('Invalid Silo URL.');
  }
  assertSafeSiloHost(url.hostname);
  return url.href.replace(/\/+$/, '');
}

async function read(connection: Connection, url: URL, signal: AbortSignal): Promise<Row> {
  if (!connection.apiKey) throw new Error('Silo monitoring key missing.');
  const response = await fetch(url.toString(), {
    headers: { Accept: 'application/json', Authorization: `Bearer ${connection.apiKey}` },
    cache: 'no-store', redirect: 'error', signal,
  });
  if (!response.ok) throw new Error(`Silo API: HTTP ${response.status}`);
  return object(await response.json());
}

async function checkHistory(connection: Connection): Promise<void> {
  const url = new URL(`${normalizeSiloUrl(connection.url)}/api/v2/admin/playback-history/capabilities`);
  const body = await read(connection, url, AbortSignal.timeout(15_000));
  if (body.state !== 'available' || body.available !== true || body.allowed !== true) {
    throw new Error('Silo playback history is disabled or unavailable.');
  }
}

async function pages(connection: Connection, endpoint: string, params = new URLSearchParams(), maxPages = 250): Promise<Row[]> {
  const url = new URL(`${normalizeSiloUrl(connection.url)}/api/v2/admin/${endpoint}`);
  url.search = params.toString();
  url.searchParams.set('limit', String(PAGE_SIZE));
  const results: Row[] = [];
  const cursors = new Set<string>();
  // Bound the entire read, not only individual pages.
  const signal = AbortSignal.timeout(30_000);
  for (let count = 0; count < maxPages; count++) {
    const body = await read(connection, url, signal);
    if (!Array.isArray(body.items) || body.items.length > PAGE_SIZE) throw new Error('Invalid Silo page.');
    results.push(...body.items.map(object));
    const page = object(body.page);
    if (page.has_more === false && page.next_cursor == null) return results;
    if (page.has_more !== true || typeof page.next_cursor !== 'string' || !page.next_cursor || cursors.has(page.next_cursor)) {
      throw new Error('Incomplete Silo pagination.');
    }
    cursors.add(page.next_cursor);
    url.searchParams.set('cursor', page.next_cursor);
  }
  throw new Error('Silo pagination limit exceeded.');
}

export async function testSilo(url: string, apiKey: string) {
  try {
    await Promise.all([
      pages({ url, apiKey }, 'sessions'),
      checkHistory({ url, apiKey }),
      pages({ url, apiKey }, 'playback-history', new URLSearchParams({ ended_after: new Date().toISOString() })),
      read({ url, apiKey }, new URL(`${normalizeSiloUrl(url)}/api/v2/admin/catalog/items?limit=1`), AbortSignal.timeout(15_000))
        .then((body) => { if (!Array.isArray(body.items)) throw new Error('Invalid Silo catalog response.'); }),
    ]);
    return { ok: true, message: 'Silo API v2: sessions, history and catalog are readable.' };
  } catch (error) {
    return { ok: false, message: error instanceof Error && /^(Silo API: HTTP \d+|Silo playback history is disabled or unavailable\.)$/.test(error.message)
      ? error.message : 'Silo API v2 could not be verified. Check the URL, version and monitoring key.' };
  }
}

function externalIds(kind: string, imdb: unknown, tmdb: unknown, tvdb: unknown): string[] {
  return ([[imdb, 'imdb', /^tt\d+$/i], [tmdb, 'tmdb', /^[1-9]\d*$/],
    ...(kind === 'show' ? [[tvdb, 'tvdb', /^[1-9]\d*$/]] : [])] as [unknown, string, RegExp][])
    .flatMap(([value, provider, pattern]) => (typeof value === 'string' ? value.split(',') : [])
      .map((part) => part.trim().toLowerCase()).filter((part) => pattern.test(part))
      .map((part) => `${kind}:${provider}:${part}`));
}

async function catalog(connection: Connection, ids: string[]): Promise<Map<string, Row>> {
  const result = new Map<string, Row>();
  const unique = [...new Set(ids)];
  if (unique.length > 10_000) throw new Error('Silo catalog lookup limit exceeded.');
  for (let offset = 0; offset < unique.length; offset += PAGE_SIZE) {
    const batch = unique.slice(offset, offset + PAGE_SIZE);
    const requested = new Set(batch);
    for (const row of await pages(connection, 'catalog/items', new URLSearchParams(batch.map((key) => ['content_ids', key])))) {
      const key = id(row.content_id);
      if (!requested.has(key) || result.has(key)) throw new Error('Invalid Silo catalog identity.');
      result.set(key, row);
    }
  }
  return result;
}

export interface SiloPlaybackProtection {
  active: Set<string>;
  latest: Map<string, number>;
  unidentifiable: Set<string>;
  identifiable: Set<string>;
}

/** Local history is never modified: Silo keys and profiles are not Plex IDs. */
export async function siloPlaybackProtection(since?: number): Promise<SiloPlaybackProtection> {
  const config = getSiloProtection();
  const active = new Set<string>();
  const latest = new Map<string, number>();
  const unidentifiable = new Set<string>();
  const identifiable = new Set<string>();
  if (!config.enabled) return { active, latest, unidentifiable, identifiable };
  const [directLive, directHistory, extra] = await Promise.all([
    pages(config, 'sessions'),
    since === undefined ? [] : pages(config, 'playback-history', new URLSearchParams({ ended_after: new Date(since * 1000).toISOString() })),
    config.tracearrServerId ? tracearrSiloObservations(config.tracearrServerId, since) : [],
    since === undefined ? undefined : checkHistory(config),
  ]);
  const observations = [...directLive.map((row) => ({ row, active: true })),
    ...directHistory.map((row) => ({ row, active: false })), ...extra];
  const video = observations.filter(({ row }) => !['audio', 'track', 'music', 'audiobook', 'book', 'podcast', 'podcast_episode', 'photo', 'trailer'].includes(String(row.media_type)))
    .map(({ row, active }) => {
      if (!['movie', 'episode'].includes(String(row.media_type))) throw new Error('Unsupported Silo playback type.');
      const endedAt = active ? 0 : Date.parse(id(row.ended_at)) / 1000;
      if (!active && (!Number.isFinite(endedAt) || endedAt <= 0)) throw new Error('Invalid Silo playback timestamp.');
      return { key: id(row.media_item_id), episode: row.media_type === 'episode', active, endedAt };
    });
  const media = await catalog(config, video.map((row) => row.key));
  const series = await catalog(config, video.filter((row) => row.episode).map(({ key }) => {
    const item = media.get(key);
    if (item?.type !== 'episode') throw new Error('Silo episode identity could not be verified.');
    return id(item.series_id);
  }));
  const index = new Map<string, Set<string>>();
  const rows = getDb().prepare('SELECT rating_key, library_kind, guid_imdb, guid_tmdb, guid_tvdb FROM media_items WHERE removed = 0').all() as Array<{
    rating_key: string; library_kind: string; guid_imdb: string | null; guid_tmdb: string | null; guid_tvdb: string | null;
  }>;
  for (const row of rows) {
    const ids = externalIds(row.library_kind, row.guid_imdb, row.guid_tmdb, row.guid_tvdb);
    if (!ids.length) unidentifiable.add(row.rating_key);
    else identifiable.add(row.rating_key);
    for (const key of ids) {
      const keys = index.get(key) ?? new Set<string>();
      keys.add(row.rating_key);
      index.set(key, keys);
    }
  }
  for (const row of video) {
    const item = row.episode ? series.get(id(media.get(row.key)?.series_id)) : media.get(row.key);
    if (!item || item.type !== (row.episode ? 'series' : 'movie')) throw new Error('Silo playback identity could not be verified.');
    const keys = externalIds(row.episode ? 'show' : 'movie', item.imdb_id, item.tmdb_id, item.tvdb_id);
    // Protect every matching representation rather than choosing an ambiguous winner.
    if (!keys.length) throw new Error('Silo title has no usable external identity.');
    const matches = new Set(keys.flatMap((key) => [...(index.get(key) ?? [])]));
    if (!matches.size) throw new Error('Silo playback could not be matched to the Plex catalog.');
    for (const ratingKey of matches) {
      if (row.active) active.add(ratingKey);
      else latest.set(ratingKey, Math.max(latest.get(ratingKey) ?? 0, Math.ceil(row.endedAt)));
    }
  }
  if (JSON.stringify(config) !== JSON.stringify(getSiloProtection())) throw new Error('Silo protection configuration changed.');
  return { active, latest, unidentifiable, identifiable };
}