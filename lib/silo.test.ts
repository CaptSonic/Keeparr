import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { __closeDb, __setTestDbToMemory } from './db';
import { upsertMediaBatch } from './queries';
import { writeSetting } from './settings';
import { siloPlaybackProtection } from './silo';

const page = (items: unknown[], next?: string) => Response.json({ items,
  page: next ? { has_more: true, next_cursor: next } : { has_more: false } });

describe('shared Silo playback protection', () => {
  beforeEach(() => {
    __setTestDbToMemory();
    writeSetting('silo_protection_enabled', '1');
    writeSetting('silo_url', 'http://silo');
    writeSetting('silo_api_key', 'key');
    upsertMediaBatch([{ ratingKey: '42', sectionId: 'movies', libraryKind: 'movie', title: 'Movie',
      year: null, thumb: null, sizeBytes: 0, addedAt: 1, guidTmdb: '90', guidTvdb: null }]);
  });
  afterEach(() => { vi.unstubAllGlobals(); __closeDb(); });

  it('uses direct live playback even if Tracearr returns zero streams and merges history by latest time', async () => {
    writeSetting('silo_tracearr_server_id', 'silo-server');
    writeSetting('tracearr_url', 'http://tracearr');
    writeSetting('tracearr_api_key', 'trace-key');
    const last = '2026-11-30T00:00:00.000Z';
    vi.stubGlobal('fetch', vi.fn(async (input: string, init?: RequestInit) => {
      const url = new URL(input);
      expect(init?.method ?? 'GET').toBe('GET');
      if (url.hostname === 'tracearr') {
        if (url.pathname.endsWith('/servers')) return Response.json({ data: [{ server_id: 'silo-server', server_type: 'silo', status: 'up', historical: false }] });
        if (url.pathname.endsWith('/streams')) return Response.json({ data: [] });
        return Response.json({ data: [{ server_id: 'silo-server', server_type: 'silo', rating_key: 'silo-item',
          media_type: 'movie', stopped_at: last }], meta: { nextCursor: null } });
      }
      expect(init?.headers).toMatchObject({ Authorization: 'Bearer key' });
      if (url.pathname.endsWith('/capabilities')) return Response.json({ state: 'available', available: true, allowed: true });
      if (url.pathname.endsWith('/sessions')) return page([{ media_type: 'movie', media_item_id: 'silo-item', is_paused: true }]);
      if (url.pathname.endsWith('/playback-history')) return url.searchParams.has('cursor')
        ? page([{ media_type: 'movie', media_item_id: 'silo-item', ended_at: '2026-11-29T00:00:00.000Z' }]) : page([], 'next');
      return page([{ content_id: 'silo-item', type: 'movie', tmdb_id: '90' }]);
    }));
    const protection = await siloPlaybackProtection(Date.parse('2026-11-01') / 1000);
    expect(protection.active).toEqual(new Set(['42']));
    expect(protection.latest).toEqual(new Map([['42', Date.parse(last) / 1000]]));
  });

  it('never treats incomplete pagination as no active streams', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => page([], 'repeated')));
    await expect(siloPlaybackProtection()).rejects.toThrow('Incomplete Silo pagination');
  });

  it('fails closed on a playback row without a catalog identity', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: string) => input.includes('/sessions')
      ? page([{ media_type: 'movie', media_item_id: 'unknown' }]) : page([])));
    await expect(siloPlaybackProtection()).rejects.toThrow('identity');
  });
});