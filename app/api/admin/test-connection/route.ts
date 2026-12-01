import { NextResponse } from 'next/server';
import { requireAdmin } from '@/lib/auth';
import { errorResponse } from '@/lib/route-helpers';
import { getServerIdentity } from '@/lib/plex';
import {
  getRadarrInstances,
  getSeerrKey,
  getServerToken,
  getSonarrInstances,
  getTautulliKey,
  getTracearrKey,
  getSiloProtection,
  getMaintainerrConfig,
} from '@/lib/settings';
import { logEvent } from '@/lib/queries';
import { testTautulli } from '@/lib/tautulli';
import { testTracearr } from '@/lib/tracearr';
import { normalizeSiloUrl, testSilo } from '@/lib/silo';
import { testSeerr } from '@/lib/seerr';
import { testArr } from '@/lib/arr';
import { testJellyfin } from '@/lib/jellyfin';
import { testMaintainerr } from '@/lib/maintainerr';

export const runtime = 'nodejs';

interface Body {
  service: 'plex' | 'jellyfin' | 'emby' | 'tautulli' | 'tracearr' | 'seerr' | 'sonarr' | 'radarr' | 'maintainerr' | 'silo';
  url: string;
  apiKey?: string;
  token?: string;
  /** For re-testing a saved Sonarr/Radarr instance without re-typing its key. */
  instanceId?: string;
}

/** Probe a service's reachability with the provided (unsaved) credentials. The
 *  result is also written to the app log (Settings → Logs) so failures are
 *  diagnosable without server console access. */
export async function POST(req: Request) {
  try {
    await requireAdmin();
    const body = (await req.json()) as Body;

    let result: { ok: boolean; message: string; collections?: unknown[] };
    if (body.service === 'plex') {
      try {
        // Fall back to the saved server token (e.g. when re-testing a manual URL).
        const token = body.token || getServerToken() || '';
        const id = await getServerIdentity(body.url, token);
        result = { ok: true, message: `Reached ${id.friendlyName}` };
      } catch (e) {
        result = { ok: false, message: String(e) };
      }
    } else if (body.service === 'jellyfin' || body.service === 'emby') {
      result = await testJellyfin(body.url);
    } else if (body.service === 'tautulli') {
      // Blank key → fall back to the saved one (re-testing a saved connection).
      result = await testTautulli(body.url, body.apiKey || getTautulliKey() || '');
    } else if (body.service === 'tracearr') {
      result = await testTracearr(body.url, body.apiKey || getTracearrKey() || '');
    } else if (body.service === 'silo') {
      try {
        const url = normalizeSiloUrl(body.url);
        const saved = getSiloProtection();
        result = await testSilo(url, body.apiKey?.trim() || (saved.url === url ? saved.apiKey : ''));
      } catch {
        result = { ok: false, message: 'Invalid Silo connection settings.' };
      }
    } else if (body.service === 'seerr') {
      result = await testSeerr(body.url, body.apiKey || getSeerrKey() || '');
    } else if (body.service === 'sonarr' || body.service === 'radarr') {
      // Blank key + a saved instance id → use that instance's stored key.
      let key = body.apiKey ?? '';
      if (!key && body.instanceId) {
        const insts =
          body.service === 'sonarr' ? getSonarrInstances() : getRadarrInstances();
        key = insts.find((i) => i.id === body.instanceId)?.apiKey ?? '';
      }
      result = await testArr(body.url, key);
    } else if (body.service === 'maintainerr') {
      result = await testMaintainerr(body.url || getMaintainerrConfig().url);
    } else {
      return NextResponse.json({ error: 'bad_service' }, { status: 400 });
    }

    logEvent(
      result.ok ? 'info' : 'warn',
      'connection',
      `Test ${body.service}${body.service === 'silo' ? '' : ` (${body.url})`}: ${result.ok ? 'OK' : 'failed'} — ${result.message}`
    );
    return NextResponse.json(result);
  } catch (e) {
    return errorResponse(e);
  }
}
