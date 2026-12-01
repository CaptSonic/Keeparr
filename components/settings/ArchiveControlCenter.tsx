'use client';

import { useCallback, useEffect, useState } from 'react';
import { formatBytes, formatDate } from '@/lib/i18n';
import { useLocale } from '../LocaleProvider';
import { Card, btnCls, btnGhost, inputCls } from './ui';
import type { ArchiveInspection } from '@/lib/archive';

interface Target {
  ratingKey: string;
  title: string;
  year: number | null;
  keptByAnyone: boolean;
  effectiveMode: string;
  instanceName: string | null;
  observationStatus?: 'waiting_for_sync' | 'observing' | 'ready';
  dueAt?: number | null;
}

interface Preview {
  ready: boolean;
  reason?: string;
  runId?: string;
  title: string;
  fileCount: number;
  episodeIds: number[];
  allEpisodeIds: number[];
  totalBytes: number;
  seasonNumbers: number[];
  instanceName?: string;
}

interface Run {
  id: string;
  ratingKey: string;
  status: string;
  createdAt: number;
  executedAt: number | null;
  preview: { title?: string; fileCount?: number };
  result?: { phase?: string; reason?: string; monitoring?: string } | null;
}

interface ArchivedEpisode {
  episodeId: number;
  instanceId: string;
  seriesTitle: string;
  seasonNumber: number;
  episodeNumber: number;
  episodeTitle: string | null;
  status: string;
  lastError: string | null;
}

interface PlaceholderSettings {
  enabled: boolean;
  archiveRoot: string;
  plexArchiveRoot: string;
  templatePath: string;
  automaticRestore: boolean;
  plexRefresh: boolean;
  webhookSecret: string;
}

interface SonarrInstance {
  id: string;
  name: string;
  url: string;
}

export default function ArchiveControlCenter() {
  const { locale } = useLocale();
  const de = locale === 'de';
  const [targets, setTargets] = useState<Target[]>([]);
  const [runs, setRuns] = useState<Run[]>([]);
  const [locks, setLocks] = useState<Run[] | null>(null);
  const [locksUnavailable, setLocksUnavailable] = useState(false);
  const [episodes, setEpisodes] = useState<ArchivedEpisode[]>([]);
  const [settings, setSettings] = useState<PlaceholderSettings | null>(null);
  const [sonarrInstances, setSonarrInstances] = useState<SonarrInstance[]>([]);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [inspecting, setInspecting] = useState(false);
  const [inspection, setInspection] = useState<{ runId: string; result: ArchiveInspection } | null>(null);

  const loadLocks = useCallback(async () => {
    try {
      const response = await fetch('/api/admin/archive?locks=1', { cache: 'no-store' });
      if (!response.ok) throw new Error('archive_locks_unavailable');
      const data = await response.json();
      if (!Array.isArray(data.locks)) throw new Error('invalid_archive_locks');
      setLocks(data.locks);
      setLocksUnavailable(false);
    } catch {
      setLocksUnavailable(true);
    }
  }, []);

  const load = useCallback(async () => {
    const [response, settingsResponse] = await Promise.all([
      fetch('/api/admin/archive', { cache: 'no-store' }),
      fetch('/api/admin/settings', { cache: 'no-store' }),
      loadLocks(),
    ]);
    if (!response.ok || !settingsResponse.ok) throw new Error('load_failed');
    const [data, settingsData] = await Promise.all([response.json(), settingsResponse.json()]);
    setTargets(data.targets ?? []);
    setRuns(data.runs ?? []);
    setEpisodes(data.episodes ?? []);
    setSettings(settingsData.archivePlaceholders ?? null);
    setSonarrInstances(settingsData.sonarr?.instances ?? []);
  }, [loadLocks]);

  useEffect(() => {
    load().catch(() =>
      setError(
        de
          ? 'Archivierungsdaten konnten nicht geladen werden.'
          : 'Could not load archive data.'
      )
    );
  }, [load, de]);

  function blockLabel(reason: string): string {
    if (reason === 'silo_active_playback') return de ? 'Läuft gerade in Silo oder ist dort pausiert' : 'Playing or paused in Silo';
    if (reason === 'silo_recent_playback') return de ? 'Kürzlich in Silo angesehen' : 'Recently played in Silo';
    if (reason === 'silo_unverifiable') return de ? 'Wiedergabe nicht sicher prüfbar' : 'Playback could not be verified';
    if (reason === 'active_playback') return de ? 'Läuft gerade in Plex oder ist dort pausiert' : 'Playing or paused in Plex';
    if (reason === 'archive_conflict') return de ? 'Für diese Serie läuft bereits eine Archivierung oder ein früherer Lauf muss geprüft werden' : 'An archive is running for this series or a previous run needs review';
    if (reason === 'archive_interrupted') return de ? 'Durch Keeparr-Neustart unterbrochen; bitte prüfen' : 'Interrupted by Keeparr restart; review required';
    if (reason === 'delete_outcome_unknown') return de ? 'Ausgang der Löschung unklar. Dateien und Überwachung in Sonarr prüfen; nicht erneut ausführen' : 'Deletion outcome unknown. Check files and monitoring in Sonarr; do not retry';
    return reason;
  }

  async function inspectRun(runId: string) {
    setInspecting(true);
    setInspection(null);
    try {
      const response = await fetch(`/api/admin/archive?inspect=${encodeURIComponent(runId)}`, { cache: 'no-store' });
      if (![200, 404, 409].includes(response.status)) throw new Error('archive_inspection_failed');
      setInspection({ runId, result: await response.json() as ArchiveInspection });
    } catch {
      setInspection({ runId, result: { ok: false, reason: 'sonarr_unavailable' } });
    } finally {
      setInspecting(false);
    }
  }

  async function createPreview(ratingKey: string) {
    setBusy(ratingKey);
    setError('');
    setPreview(null);
    try {
      const response = await fetch('/api/admin/archive', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ratingKey }),
      });
      const data = (await response.json()) as Preview;
      setPreview(data);
      if (!response.ok) {
        setError(`${de ? 'Blockiert' : 'Blocked'}: ${blockLabel(data.reason ?? 'unknown')}`);
      }
    } catch {
      setError(de ? 'Vorschau fehlgeschlagen.' : 'Preview failed.');
    } finally {
      setBusy(null);
      await load().catch(() => undefined);
    }
  }

  async function execute() {
    if (!preview?.runId) return;
    const confirmed = window.confirm(
      de
        ? `${preview.fileCount} Episodendateien wirklich über Sonarr entfernen?`
        : `Really remove ${preview.fileCount} episode files through Sonarr?`
    );
    if (!confirmed) return;
    setBusy(preview.runId);
    setError('');
    try {
      const response = await fetch('/api/admin/archive', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ runId: preview.runId }),
      });
      const data = await response.json();
      if (!response.ok) {
        const reason = data.reason ?? data.error ?? 'unknown';
        const detail = typeof data.message === 'string' && data.message.trim()
          ? ` — ${data.message}`
          : '';
        setError(
          `${de ? 'Ausführung blockiert/fehlgeschlagen' : 'Execution blocked/failed'}: ${blockLabel(reason)}${detail}`
        );
      } else {
        setPreview(null);
      }
    } catch {
      setError(de ? 'Ausführung fehlgeschlagen.' : 'Execution failed.');
    } finally {
      setBusy(null);
      await load().catch(() => undefined);
    }
  }

  async function saveSettings() {
    if (!settings) return;
    setBusy('settings');
    setError('');
    try {
      const response = await fetch('/api/admin/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ archivePlaceholders: settings }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.message ?? data.error ?? 'save_failed');
      await load();
    } catch (reason) {
      setError(`${de ? 'Speichern fehlgeschlagen' : 'Save failed'}: ${String(reason)}`);
    } finally {
      setBusy(null);
    }
  }

  async function restore(instanceId: string, episodeIds: number[]) {
    setBusy(`restore:${instanceId}:${episodeIds.join(',')}`);
    setError('');
    try {
      const response = await fetch('/api/admin/archive', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ instanceId, episodeIds }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error ?? 'restore_failed');
      await load();
    } catch (reason) {
      setError(`${de ? 'Wiederherstellung fehlgeschlagen' : 'Restore failed'}: ${String(reason)}`);
    } finally {
      setBusy(null);
    }
  }

  async function repairPlaceholder(instanceId: string, episodeId: number) {
    setBusy(`repair:${instanceId}:${episodeId}`);
    setError('');
    try {
      const response = await fetch('/api/admin/archive', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'repair-placeholder', instanceId, episodeId }),
      });
      const data = await response.json();
      if (!response.ok) {
        throw new Error(data.message ?? data.error ?? 'placeholder_repair_failed');
      }
      await load();
    } catch (reason) {
      setError(`${de ? 'Platzhalter-Reparatur fehlgeschlagen' : 'Placeholder repair failed'}: ${String(reason)}`);
    } finally {
      setBusy(null);
    }
  }

  return (
    <div>
      <div className="mb-5">
        <h2 className="text-xl font-bold">
          {de ? 'Serien-Archivierung' : 'Series archiving'}
        </h2>
        <p className="mt-1 text-sm text-slate-400">
          {de
            ? 'Sichere Zwei-Schritt-Ausführung über Sonarr mit integrierten Plex-Platzhaltern und Wiederherstellung.'
            : 'Safe two-step execution through Sonarr with integrated Plex placeholders and restore.'}
        </p>
      </div>

      {error && (
        <div className="mb-4 rounded border border-red-800 bg-red-950/30 p-3 text-sm text-red-300">
          {error}
        </div>
      )}

      {preview?.ready && (
        <Card title={de ? 'Freigabevorschau' : 'Execution preview'}>
          <p className="text-sm">
            <strong>{preview.title}</strong> · {preview.instanceName}
          </p>
          <p className="mt-2 text-sm text-slate-400">
            {preview.fileCount} {de ? 'Dateien' : 'files'} ·{' '}
            {preview.episodeIds.length} {de ? 'Episoden' : 'episodes'} ·{' '}
            {formatBytes(preview.totalBytes, locale)} · {de ? 'Staffeln' : 'seasons'}:{' '}
            {preview.seasonNumbers.join(', ') || '—'}
          </p>
          <div className="mt-4 flex gap-2">
            <button className={btnCls} disabled={!!busy} onClick={execute}>
              {de ? 'Jetzt über Sonarr archivieren' : 'Archive through Sonarr now'}
            </button>
            <button className={btnGhost} onClick={() => setPreview(null)}>
              {de ? 'Verwerfen' : 'Discard'}
            </button>
          </div>
        </Card>
      )}

      {settings && (
        <Card title={de ? 'Plex-Platzhalter' : 'Plex placeholders'}>
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" checked={settings.enabled}
              onChange={(event) => setSettings({ ...settings, enabled: event.target.checked })} />
            {de ? 'Platzhalter bei neuen Archivierungen erzeugen' : 'Create placeholders for new archives'}
          </label>
          <div className="mt-4 grid gap-4 md:grid-cols-2">
            <label className="text-sm">
              <span className="mb-1 block text-slate-400">{de ? 'Archiv-Root in Keeparr' : 'Archive root in Keeparr'}</span>
              <input className={inputCls} value={settings.archiveRoot}
                onChange={(event) => setSettings({ ...settings, archiveRoot: event.target.value })} />
            </label>
            <label className="text-sm">
              <span className="mb-1 block text-slate-400">{de ? 'Derselbe Root aus Plex-Sicht' : 'Same root as seen by Plex'}</span>
              <input className={inputCls} value={settings.plexArchiveRoot}
                onChange={(event) => setSettings({ ...settings, plexArchiveRoot: event.target.value })} />
            </label>
            <label className="text-sm md:col-span-2">
              <span className="mb-1 block text-slate-400">{de ? 'Abspielbare Placeholder-Vorlage' : 'Playable placeholder template'}</span>
              <input className={inputCls} value={settings.templatePath}
                onChange={(event) => setSettings({ ...settings, templatePath: event.target.value })} />
            </label>
          </div>
          <div className="mt-4 flex flex-wrap gap-5 text-sm">
            <label className="flex items-center gap-2"><input type="checkbox"
              checked={settings.automaticRestore}
              onChange={(event) => setSettings({ ...settings, automaticRestore: event.target.checked })} />
              {de ? 'Plex-Wiedergabe startet Restore' : 'Plex playback starts restore'}
            </label>
            <label className="flex items-center gap-2"><input type="checkbox"
              checked={settings.plexRefresh}
              onChange={(event) => setSettings({ ...settings, plexRefresh: event.target.checked })} />
              {de ? 'Plex nach Änderungen scannen' : 'Refresh Plex after changes'}
            </label>
          </div>
          <div className="mt-4 rounded-md bg-slate-950/50 p-3 text-xs text-slate-400">
            <p className="font-semibold text-slate-300">Plex webhook</p>
            <code className="break-all">{typeof window !== 'undefined' ? window.location.origin : ''}/api/webhooks/plex?token={settings.webhookSecret}</code>
            <p className="mt-2 font-semibold text-slate-300">Sonarr webhook ({de ? 'je Instanz' : 'per instance'})</p>
            {sonarrInstances.length === 0 ? (
              <p>
                {de
                  ? 'Keine Sonarr-Instanz konfiguriert. Füge sie zuerst unter Einstellungen → Verbindungen hinzu.'
                  : 'No Sonarr instance configured. Add one under Settings → Connections first.'}
              </p>
            ) : (
              <div className="mt-1 space-y-2">
                {sonarrInstances.map((instance) => (
                  <div key={instance.id}>
                    <p>
                      <span className="font-semibold text-slate-300">
                        {instance.name || 'Sonarr'}
                      </span>{' '}
                      · Instance ID: <code>{instance.id}</code>
                    </p>
                    <code className="block break-all">
                      {typeof window !== 'undefined' ? window.location.origin : ''}/api/webhooks/sonarr?instance={encodeURIComponent(instance.id)}&amp;token={encodeURIComponent(settings.webhookSecret)}
                    </code>
                  </div>
                ))}
              </div>
            )}
          </div>
          <button className={`${btnCls} mt-4`} disabled={!!busy} onClick={saveSettings}>
            {busy === 'settings' ? (de ? 'Speichere…' : 'Saving…') : (de ? 'Konfiguration speichern' : 'Save configuration')}
          </button>
        </Card>
      )}

      <Card title={de ? 'Ausstehende Serien' : 'Pending series'}>
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead className="text-left text-xs uppercase text-slate-500">
              <tr>
                <th className="p-2">{de ? 'Serie' : 'Series'}</th>
                <th className="p-2">Sonarr</th>
                <th className="p-2">Status</th>
                <th className="p-2" />
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800">
              {targets.map((target) => (
                <tr key={target.ratingKey}>
                  <td className="p-2">
                    {target.title}
                    {target.year ? ` (${target.year})` : ''}
                  </td>
                  <td className="p-2 text-slate-400">
                    {target.instanceName ?? '—'}
                  </td>
                  <td className="p-2">
                    {target.keptByAnyone ? (
                      <span className="text-amber-300">Keep-Veto</span>
                    ) : target.observationStatus === 'waiting_for_sync' ? (
                      <span className="text-amber-300">{de ? 'Wartet auf erfolgreichen Sync' : 'Waiting for successful sync'}</span>
                    ) : target.observationStatus === 'observing' ? (
                      <span className="text-amber-300">
                        {de ? 'In Beobachtung · fällig am ' : 'Observing · due '}
                        {target.dueAt != null ? formatDate(target.dueAt * 1000, locale) : '—'}
                      </span>
                    ) : target.observationStatus === 'ready' ? (
                      <span className="text-emerald-300">{de ? 'Bereit zur Vorschau' : 'Ready for preview'}</span>
                    ) : (
                      target.effectiveMode
                    )}
                  </td>
                  <td className="p-2 text-right">
                    <button
                      className={btnGhost}
                      disabled={
                        !!busy ||
                        target.keptByAnyone ||
                        (target.observationStatus !== undefined && target.observationStatus !== 'ready') ||
                        target.effectiveMode !== 'archive_existing'
                      }
                      onClick={() => createPreview(target.ratingKey)}
                    >
                      {busy === target.ratingKey
                        ? de
                          ? 'Prüfe…'
                          : 'Checking…'
                        : de
                          ? 'Vorschau'
                          : 'Preview'}
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {targets.length === 0 && (
          <p className="py-4 text-sm text-slate-500">
            {de
              ? 'Keine freigegebenen oder automatisch geeigneten Serien. Automatische Vorschläge benötigen aktivierte Serienregeln, eine ausgewählte Serienbibliothek und vertrauenswürdige Wiedergabedaten.'
              : 'No released or automatically eligible series. Automatic suggestions require enabled series rules, a selected series library, and trusted watch data.'}
          </p>
        )}
      </Card>

      <Card title={de ? 'Archivierte Episoden' : 'Archived episodes'}>
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead className="text-left text-xs uppercase text-slate-500"><tr>
              <th className="p-2">{de ? 'Episode' : 'Episode'}</th><th className="p-2">Status</th><th className="p-2" />
            </tr></thead>
            <tbody className="divide-y divide-slate-800">
              {episodes.map((episode) => (
                <tr key={`${episode.instanceId}:${episode.episodeId}`}>
                  <td className="p-2">{episode.seriesTitle} · S{String(episode.seasonNumber).padStart(2, '0')}E{String(episode.episodeNumber).padStart(2, '0')}{episode.episodeTitle ? ` · ${episode.episodeTitle}` : ''}
                    {episode.lastError && <div className="text-xs text-red-300">{episode.lastError}</div>}</td>
                  <td className="p-2 text-slate-400">{episode.status}</td>
                  <td className="p-2 text-right">
                    {episode.status === 'failed' ? (
                      <button className={btnGhost} disabled={!!busy}
                        onClick={() => repairPlaceholder(episode.instanceId, episode.episodeId)}>
                        {busy === `repair:${episode.instanceId}:${episode.episodeId}`
                          ? (de ? 'Prüfe…' : 'Checking…')
                          : (de ? 'Platzhalter reparieren' : 'Repair placeholder')}
                      </button>
                    ) : (
                      <button className={btnGhost}
                        disabled={!!busy || episode.status !== 'archived'}
                        onClick={() => restore(episode.instanceId, [episode.episodeId])}>
                        {episode.status === 'restoring' ? (de ? 'Läuft…' : 'Running…') : (de ? 'Wiederherstellen' : 'Restore')}
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {episodes.length === 0 && <p className="py-4 text-sm text-slate-500">{de ? 'Noch keine manifestierten Platzhalter.' : 'No manifested placeholders yet.'}</p>}
      </Card>

      {[
        { key: 'locks', title: de ? 'Aktive Archiv-Sperren' : 'Active archive locks', entries: locks ?? [] },
        { key: 'audit', title: de ? 'Audit-Verlauf' : 'Audit history', entries: runs },
      ].map(({ key, title, entries }) => <Card key={key} title={title}>
        {key === 'locks' && <div className="mb-3 space-y-2 text-sm text-slate-400">
          <button type="button" className={btnGhost} onClick={() => void loadLocks()}>{de ? 'Sperren aktualisieren' : 'Refresh locks'}</button>
          {locksUnavailable ? <p role="status">{de ? 'Sperren konnten nicht aktualisiert werden. Angezeigte Daten können veraltet sein.' : 'Could not refresh locks. Displayed data may be stale.'}</p>
            : locks === null ? <p>{de ? 'Sperren werden geladen …' : 'Loading locks …'}</p>
            : locks.length === 0 ? <p>{de ? 'Keine aktiven Archiv-Sperren.' : 'No active archive locks.'}</p> : null}
        </div>}
        <div className="divide-y divide-slate-800 text-sm">
          {entries.map((run) => (
            <div
              key={run.id}
              className="grid gap-1 py-2 sm:grid-cols-[1fr_8rem_12rem]"
            >
              <span>{run.preview?.title ?? run.ratingKey}</span>
              <span className="text-slate-400">{run.status === 'needs_review' ? (de ? 'Prüfung nötig' : 'Needs review') : run.status}</span>
              <span className="text-slate-500">
                {formatDate((run.executedAt ?? run.createdAt) * 1000, locale, {
                  dateStyle: 'short',
                  timeStyle: 'short',
                })}
              </span>
              {run.result?.reason && <p className="text-xs text-slate-400 sm:col-span-3">
                {blockLabel(run.result.reason)}{run.result.monitoring === 'restored' ? (de ? ' · Überwachung wiederhergestellt' : ' · Monitoring restored') : ''}
              </p>}
              {(run.result?.phase || run.result?.reason === 'archive_interrupted') && <p className="text-xs text-slate-400 sm:col-span-3">
                {de ? 'Letzte gespeicherte Phase' : 'Last recorded phase'}: {({
                  preparing_monitoring: de ? 'Überwachung vorbereiten' : 'Prepare monitoring',
                  deleting_files: de ? 'Löschschritt begonnen; Ausgang nicht bestätigt' : 'Deletion step started; outcome not confirmed',
                  delete_acknowledged: de ? 'Löschung quittiert; Abschluss nicht bestätigt' : 'Deletion acknowledged; completion not confirmed',
                } as Record<string, string>)[run.result.phase ?? ''] ?? (de ? 'Unbekannt' : 'Unknown')}
              </p>}
              {key === 'locks' && <div className="space-y-2 sm:col-span-3">
                <button type="button" className={btnGhost} disabled={inspecting || busy !== null} onClick={() => void inspectRun(run.id)}>
                  {de ? 'Sonarr-Stand prüfen' : 'Inspect Sonarr state'}
                </button>
                {inspection?.runId === run.id && <div role="status" className="space-y-1 break-words text-xs text-slate-400">
                  {inspection.result.ok ? <>
                    <p>{formatDate(inspection.result.checkedAt * 1000, locale, { dateStyle: 'short', timeStyle: 'medium' })}</p>
                    <p>{de ? 'In Sonarr gelistete geplante Datei-IDs' : 'Planned file IDs listed in Sonarr'}: {inspection.result.listedFileIds.join(', ') || '—'}</p>
                    <p>{de ? 'Nicht in Sonarr gelistete geplante Datei-IDs' : 'Planned file IDs not listed in Sonarr'}: {inspection.result.unlistedFileIds.join(', ') || '—'}</p>
                    <p>{de ? 'Weitere gelistete Dateien' : 'Other listed files'}: {inspection.result.otherFileCount}</p>
                    <p>{de ? 'Überwachung im Vergleich zum Ausgangszustand' : 'Monitoring compared to the original state'}: {({
                      matches_original: de ? 'unverändert' : 'matches', differs: de ? 'abweichend' : 'differs', unknown: de ? 'nicht prüfbar' : 'unknown',
                    })[inspection.result.monitoring]}</p>
                  </> : <p>{inspection.result.reason === 'archive_identity_unverified'
                    ? (de ? 'Lauf oder Sonarr-Ziel nicht eindeutig prüfbar. Prüfe den Zielserver manuell.' : 'Run or Sonarr target could not be verified. Check the target server manually.')
                    : (de ? 'Kein aktueller Sonarr-Abgleich verfügbar.' : 'No current Sonarr comparison available.')}</p>}
                  <p>{de ? 'Nur Sonarr-Inventar, kein Nachweis über Dateien auf dem Datenträger. Die Prüfsperre bleibt bestehen.' : 'Sonarr inventory only, not a disk check. The review lock remains in place.'}</p>
                </div>}
              </div>}
            </div>
          ))}
        </div>
      </Card>)}
    </div>
  );
}