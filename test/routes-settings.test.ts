import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

const { cookieJar } = vi.hoisted(() => ({ cookieJar: new Map<string, string>() }));

vi.mock('next/headers', () => ({
  cookies: async () => ({
    get: (name: string) =>
      cookieJar.has(name) ? { name, value: cookieJar.get(name)! } : undefined,
    set: (name: string, value: string) => cookieJar.set(name, value),
    delete: (name: string) => cookieJar.delete(name),
  }),
}));

import { __setTestDbToMemory, __closeDb } from '@/lib/db';
import { upsertUser } from '@/lib/queries';
import { setSessionCookie } from '@/lib/auth';
import {
  setApiKey,
  setSonarrInstances,
  getBackupRetention,
  getMaintainerrConfig,
  readSetting,
} from '@/lib/settings';
import { GET as settingsGet, PUT as settingsPut } from '@/app/api/admin/settings/route';

beforeEach(() => {
  cookieJar.clear();
  __setTestDbToMemory();
});
afterAll(() => __closeDb());

async function loginAs(plexUserId: string, isAdmin = false) {
  upsertUser({ plexUserId, username: plexUserId, email: null, thumb: null, isAdmin });
  await setSessionCookie(plexUserId);
}

const putReq = (body: unknown) =>
  new Request('http://localhost/api/admin/settings', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

describe('/api/admin/settings', () => {
  it('stores the optional Silo connection without disclosing or forwarding a saved key to another URL', async () => {
    await loginAs('admin', true);
    expect((await settingsPut(putReq({ silo: { enabled: true, url: 'http://silo/' } }))).status).toBe(400);
    expect((await settingsPut(putReq({ silo: { enabled: true, url: 'http://silo/', apiKey: 'silo-private-key' } }))).status).toBe(200);
    expect((await settingsPut(putReq({ silo: { enabled: true, url: 'http://other' } }))).status).toBe(400);
    const data = await settingsGet().then((r) => r.json());
    expect(data.silo).toEqual({ enabled: true, url: 'http://silo', hasKey: true, tracearrServerId: '' });
    expect(JSON.stringify(data)).not.toContain('silo-private-key');
  });
  it('round-trips explicit Sonarr follow-up mapping and rejects unsafe sources', async () => {
    await loginAs('admin', true);
    const hd = { id: 'hd', name: 'Sonarr', url: 'http://hd', apiKey: 'secret' };
    const target = { id: '4k', name: 'Sonarr4k', url: 'http://4k', apiKey: 'secret', deleteAfterSourceId: 'hd' };
    expect((await settingsPut(putReq({ sonarrInstances: [hd, target] }))).status).toBe(200);
    const body = await settingsGet().then((r) => r.json());
    expect(body.sonarr.instances[1]).toMatchObject({ deleteAfterSourceId: 'hd', hasKey: true });
    expect(JSON.stringify(body.sonarr)).not.toContain('secret');
    for (const source of ['missing', '4k']) {
      expect((await settingsPut(putReq({ sonarrInstances: [hd, { ...target, deleteAfterSourceId: source }] }))).status).toBe(400);
    }
    expect((await settingsPut(putReq({ sonarrInstances: [hd, { ...target, url: hd.url }] }))).status).toBe(400);
    expect((await settingsPut(putReq({ sonarrInstances: [hd, { ...target, deleteAfterSourceId: '' }] }))).status).toBe(200);
  });
  it('round-trips Tracearr selection without exposing or clearing the saved secret', async () => {
    await loginAs('admin', true);
    const serverId = '00000000-0000-4000-8000-000000000001';
    expect((await settingsPut(putReq({ plexWatchSource: 'tracearr',
      tracearr: { url: 'http://tracearr:3000/', apiKey: 'tracearr-secret', serverId } }))).status).toBe(200);
    expect((await settingsPut(putReq({ tracearr: { url: 'http://tracearr:3000', apiKey: '' } }))).status).toBe(200);
    const body = await settingsGet().then((r) => r.json());
    expect(body.plexWatchSource).toBe('tracearr');
    expect(body.tracearr).toEqual({ url: 'http://tracearr:3000', serverId, hasKey: true, configured: true });
    expect(JSON.stringify(body)).not.toContain('tracearr-secret');
    expect(readSetting('tracearr_api_key')).toBe('tracearr-secret');
    expect((await settingsPut(putReq({ tracearr: { url: 'http://tracearr:3000', serverId: '' } }))).status).toBe(200);
    expect((await settingsGet().then((r) => r.json())).tracearr.configured).toBe(false);
  });

  it('rejects invalid Tracearr configuration before changing other settings', async () => {
    await loginAs('admin', true);
    for (const patch of [{ plexWatchSource: 'invalid' }, { tracearr: null },
      { tracearr: { url: 'http://tracearr', serverId: 'not-a-uuid' } },
      { tracearr: { url: 'http://tracearr/proxy?unexpected=1' } }]) {
      expect((await settingsPut(putReq({ ...patch, appTitle: 'should-not-save' }))).status).toBe(400);
      expect(readSetting('app_title')).not.toBe('should-not-save');
    }
  });

  it('401 without a session, 403 for non-admin', async () => {
    expect((await settingsGet()).status).toBe(401);
    await loginAs('user', false);
    expect((await settingsGet()).status).toBe(403);
  });

  it('GET returns the automation apiKey (masked+copyable in the UI) but never service secrets', async () => {
    await loginAs('admin', true);
    setApiKey('my-automation-key');
    setSonarrInstances([{ id: 's1', name: 'M', url: 'http://s', apiKey: 'arr-secret' }]);
    const body = await settingsGet().then((r) => r.json());
    expect(body.apiKey).toBe('my-automation-key');
    expect(body.apiKeyConfigured).toBe(true);
    // arr instance keys stay hidden — only hasKey booleans.
    expect(JSON.stringify(body)).not.toContain('arr-secret');
    expect(body.sonarr.instances[0]).toMatchObject({ hasKey: true });
  });

  it('GET reports an empty apiKey when none is set', async () => {
    await loginAs('admin', true);
    const body = await settingsGet().then((r) => r.json());
    expect(body.apiKey).toBe('');
    expect(body.apiKeyConfigured).toBe(false);
  });

  it('PUT round-trips apiKey + backupRetention + automation bridge opt-in', async () => {
    await loginAs('admin', true);
    const res = await settingsPut(putReq({
      apiKey: 'fresh-key', backupRetention: 30, automationBridgeEnabled: true,
    }));
    expect(res.status).toBe(200);
    const body = await settingsGet().then((r) => r.json());
    expect(body.apiKey).toBe('fresh-key');
    expect(body.automationBridgeEnabled).toBe(true);
    expect(getBackupRetention()).toBe(30);
  });

  it('PUT round-trips the Maintainerr hand-off configuration', async () => {
    await loginAs('admin', true);
    const maintainerr = {
      url: 'http://maintainerr:6246/',
      movieCollectionId: 10,
      showCollectionId: 20,
      movieCollectionIds: [10],
      showCollectionIds: [20, 30],
      watchAgeDays: 365,
      requireMassApproval: true,
      ratingProtection: {
        imdb: { enabled: true, minimumScore: 8.2, minimumVotes: 15000 },
        tmdb: { enabled: false, minimumScore: 8, minimumVotes: 1000 },
      },
      observationDays: 45,
      automaticRules: {
        movie: { requesterEnabled: true, requesterDays: 90, globalEnabled: false, globalDays: 365, observationDays: 14 },
        show: { requesterEnabled: false, requesterDays: 270, globalEnabled: true, globalDays: 730, observationDays: 60 },
      },
      enabled: true,
    };
    expect((await settingsPut(putReq({ maintainerr }))).status).toBe(200);
    expect(getMaintainerrConfig()).toEqual({ ...maintainerr, url: 'http://maintainerr:6246' });
    const body = await settingsGet().then((response) => response.json());
    expect(body.maintainerr).toEqual({ ...maintainerr, url: 'http://maintainerr:6246' });
  });

  it('rejects incomplete or duplicate Maintainerr targets', async () => {
    await loginAs('admin', true);
    const incomplete = await settingsPut(putReq({
      maintainerr: {
        url: 'http://maintainerr:6246',
        movieCollectionId: null,
        showCollectionId: null,
        enabled: true,
      },
    }));
    expect(incomplete.status).toBe(400);
    expect((await incomplete.json()).error).toBe('maintainerr_incomplete');

    const duplicate = await settingsPut(putReq({
      maintainerr: {
        url: 'http://maintainerr:6246',
        movieCollectionId: 10,
        showCollectionId: 10,
        enabled: true,
      },
    }));
    expect(duplicate.status).toBe(400);
    expect((await duplicate.json()).error).toBe('maintainerr_duplicate_collection');
    expect(getMaintainerrConfig().enabled).toBe(false);
  });

  it('defaults mass approval to enabled, round-trips opt-out and preserves it on partial updates', async () => {
    await loginAs('admin', true);
    expect(getMaintainerrConfig().requireMassApproval).toBe(true);
    expect((await settingsPut(putReq({ maintainerr: { requireMassApproval: false } }))).status).toBe(200);
    expect((await settingsGet().then((response) => response.json())).maintainerr.requireMassApproval).toBe(false);
    expect((await settingsPut(putReq({ maintainerr: { watchAgeDays: 200 } }))).status).toBe(200);
    expect(getMaintainerrConfig().requireMassApproval).toBe(false);
    for (const value of [null, 'false', 0, {}, []]) {
      expect((await settingsPut(putReq({ maintainerr: { requireMassApproval: value } }))).status).toBe(400);
      expect(getMaintainerrConfig().requireMassApproval).toBe(false);
    }
    expect((await settingsPut(putReq({ maintainerr: { requireMassApproval: true } }))).status).toBe(200);
    expect(getMaintainerrConfig().requireMassApproval).toBe(true);
  });

  it('validates and merges rating protection without resetting the other source', async () => {
    await loginAs('admin', true);
    expect((await settingsPut(putReq({ maintainerr: { ratingProtection: { imdb: { enabled: true } } } }))).status).toBe(200);
    expect(getMaintainerrConfig().ratingProtection?.imdb).toEqual({ enabled: true, minimumScore: 8, minimumVotes: 10000 });
    expect((await settingsPut(putReq({ maintainerr: { ratingProtection: { tmdb: { enabled: true, minimumScore: 8.5 } } } }))).status).toBe(200);
    const before = getMaintainerrConfig();
    for (const value of [null, [], { imdb: { minimumScore: 11 } }, { tmdb: { minimumVotes: 1.5 } }, { imdb: { enabled: 'false' } }]) {
      expect((await settingsPut(putReq({ maintainerr: { ratingProtection: value } }))).status).toBe(400);
      expect(getMaintainerrConfig()).toEqual(before);
    }
    expect(before.ratingProtection?.imdb.enabled).toBe(true);
  });

  it('rejects an invalid Maintainerr watch age', async () => {
    await loginAs('admin', true);
    const response = await settingsPut(putReq({
      maintainerr: {
        url: 'http://maintainerr:6246',
        movieCollectionId: 10,
        showCollectionId: 20,
        watchAgeDays: 0,
        enabled: true,
      },
    }));
    expect(response.status).toBe(400);
    expect((await response.json()).error).toBe('maintainerr_invalid_watch_age');
  });

  it('preserves additional targets on partial updates and rejects malformed or duplicate arrays', async () => {
    await loginAs('admin', true);
    expect((await settingsPut(putReq({ maintainerr: {
      url: 'http://maintainerr:6246', movieCollectionIds: [10], showCollectionIds: [20, 30], enabled: true,
    } }))).status).toBe(200);
    expect((await settingsPut(putReq({ maintainerr: { watchAgeDays: 270 } }))).status).toBe(200);
    expect(getMaintainerrConfig()).toMatchObject({ movieCollectionIds: [10], showCollectionIds: [20, 30], watchAgeDays: 270 });
    const before = getMaintainerrConfig();
    for (const ids of [null, '30', [0], [-1], ['30'], [1.5], [20, 20], Array.from({ length: 201 }, (_, i) => i + 1)]) {
      expect((await settingsPut(putReq({ maintainerr: { showCollectionIds: ids } }))).status).toBe(400);
      expect(getMaintainerrConfig()).toEqual(before);
    }
    expect((await settingsPut(putReq({ maintainerr: { showCollectionIds: [10] } }))).status).toBe(400);
    expect(getMaintainerrConfig()).toEqual(before);
  });

  it('rejects an invalid Maintainerr observation period', async () => {
    await loginAs('admin', true);
    const response = await settingsPut(putReq({
      maintainerr: {
        url: 'http://maintainerr:6246', movieCollectionId: 10,
        showCollectionId: 20, observationDays: 0, enabled: true,
      },
    }));
    expect(response.status).toBe(400);
    expect((await response.json()).error).toBe('maintainerr_invalid_observation_days');
  });

  it.each([
    null, [], { movie: null }, { movie: { requesterDays: 0 } },
    { show: { globalDays: 3651 } }, { show: { observationDays: 366 } },
    { movie: { requesterEnabled: 'false' } }, { show: { globalDays: 1.5 } },
  ])('rejects invalid automatic rule settings: %j', async (automaticRules) => {
    await loginAs('admin', true);
    const before = getMaintainerrConfig();
    const response = await settingsPut(putReq({ maintainerr: { automaticRules } }));
    expect(response.status).toBe(400);
    expect((await response.json()).error).toBe('maintainerr_invalid_automatic_rules');
    expect(getMaintainerrConfig()).toEqual(before);
  });

  it('merges partial automatic rule updates without changing the other media kind', async () => {
    await loginAs('admin', true);
    const before = getMaintainerrConfig();
    expect((await settingsPut(putReq({ maintainerr: {
      automaticRules: { movie: { requesterDays: 90, globalEnabled: false } },
    } }))).status).toBe(200);
    const after = getMaintainerrConfig();
    expect(after.automaticRules.show).toEqual(before.automaticRules.show);
    expect(after.automaticRules.movie).toEqual({
      ...before.automaticRules.movie, requesterDays: 90, globalEnabled: false,
    });
  });
});
