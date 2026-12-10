import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  buildPlaceholderPlans,
  cleanupStaging,
  publishPlaceholders,
  removeManagedPlaceholder,
  resolveArchivePath,
  stagePlaceholders,
  validateArchivePathSettings,
  type PlaceholderPlan,
} from './archive-files';

let temp: string;
let root: string;
let template: string;

beforeEach(() => {
  temp = fs.mkdtempSync(path.join(os.tmpdir(), 'keeparr-archive-'));
  root = path.join(temp, 'archive');
  template = path.join(temp, 'placeholder.mkv');
  fs.mkdirSync(root);
  fs.writeFileSync(template, 'playable-placeholder');
});

afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(temp, { recursive: true, force: true });
});

const config = () => ({
  enabled: true,
  archiveRoot: root,
  plexArchiveRoot: '/plex/archive',
  templatePath: template,
  automaticRestore: true,
  plexRefresh: false,
  webhookSecret: 'secret',
});

describe('archive placeholder files', () => {
  it('limits archive settings to operator-authorized locations', () => {
    vi.stubEnv('ARCHIVE_ALLOWED_ROOT', root);
    vi.stubEnv('ARCHIVE_TEMPLATE_ROOT', temp);
    expect(() => validateArchivePathSettings(config())).not.toThrow();
    expect(() => validateArchivePathSettings({ ...config(), archiveRoot: temp })).toThrow(/operator-configured/);
    expect(() => validateArchivePathSettings({ ...config(), templatePath: path.join(temp, '..', 'template.mkv') }))
      .toThrow(/operator-configured/);
  });

  it('cleans up only a single staging run and rejects linked directories', () => {
    const staging = path.join(root, '.staging');
    const outside = path.join(temp, 'other');
    fs.mkdirSync(staging);
    fs.mkdirSync(outside);
    fs.symlinkSync(outside, path.join(staging, 'run-linked'), 'junction');
    expect(() => cleanupStaging(root, path.join(staging, 'file.mkv'))).toThrow(/staging path/);
    expect(() => cleanupStaging(root, path.join(staging, 'run-linked', 'file.mkv'))).toThrow(/symlink/);
    expect(fs.existsSync(outside)).toBe(true);
  });
  it('rejects traversal and absolute relative paths', () => {
    expect(() => resolveArchivePath(root, '../outside.mkv')).toThrow(/traversal|escapes/);
    expect(() => resolveArchivePath(root, path.resolve(temp, 'outside.mkv'))).toThrow(/relative/);
  });

  it('creates one placeholder for a multi-episode physical file', () => {
    const plans = buildPlaceholderPlans({
      config: config(),
      runId: 'run-1',
      series: { id: 7, title: 'A: Show', path: '/tv/A Show (2024)' },
      files: [{ id: 11, path: '/tv/A Show/file.mkv', relativePath: 'Season 1/file.mkv' }],
      episodes: [
        { id: 101, episodeFileId: 11, seasonNumber: 1, episodeNumber: 1 },
        { id: 102, episodeFileId: 11, seasonNumber: 1, episodeNumber: 2 },
      ],
    });
    expect(plans).toHaveLength(1);
    expect(plans[0].episodeIds).toEqual([101, 102]);
    expect(plans[0].relativePath).toContain('S01E01-E02');
    expect(plans[0].plexPath).toContain('/plex/archive/A Show (2024)/Season 1/');
  });

  it('preserves the original Sonarr series and nested folder names', () => {
    const [plan] = buildPlaceholderPlans({
      config: config(),
      runId: 'run-original-folders',
      series: { id: 7, title: 'SEAL Team', path: 'D:\\Serien\\SEAL Team (2017)' },
      files: [{
        id: 11,
        path: 'D:\\Serien\\SEAL Team (2017)\\Staffel 01\\WEB-DL\\episode.mkv',
        relativePath: 'Staffel 01\\WEB-DL\\episode.mkv',
      }],
      episodes: [{ id: 101, episodeFileId: 11, seasonNumber: 1, episodeNumber: 1 }],
    });
    expect(plan.relativePath).toBe(path.join(
      'SEAL Team (2017)',
      'Staffel 01',
      'WEB-DL',
      'SEAL Team - S01E01 - Archived.mkv'
    ));
    expect(plan.plexPath).toBe(
      '/plex/archive/SEAL Team (2017)/Staffel 01/WEB-DL/SEAL Team - S01E01 - Archived.mkv'
    );
  });

  it('derives original subfolders from the absolute file path when relativePath is absent', () => {
    const [plan] = buildPlaceholderPlans({
      config: config(),
      runId: 'run-derived-folders',
      series: { id: 7, title: 'Show', path: '/tv/Show Folder' },
      files: [{ id: 11, path: '/tv/Show Folder/Series 1/episode.mkv' }],
      episodes: [{ id: 101, episodeFileId: 11, seasonNumber: 1, episodeNumber: 1 }],
    });
    expect(plan.relativePath).toBe(path.join(
      'Show Folder',
      'Series 1',
      'Show - S01E01 - Archived.mkv'
    ));
  });

  it('rejects traversal in an original Sonarr relative path', () => {
    expect(() => buildPlaceholderPlans({
      config: config(),
      runId: 'run-traversal',
      series: { id: 7, title: 'Show', path: '/tv/Show' },
      files: [{ id: 11, relativePath: '../outside/episode.mkv' }],
      episodes: [{ id: 101, episodeFileId: 11, seasonNumber: 1, episodeNumber: 1 }],
    })).toThrow(/invalid relative path/);
  });

  it('stages then atomically publishes and refuses foreign collisions', () => {
    const [plan] = buildPlaceholderPlans({
      config: config(), runId: 'run-2', series: { id: 7, title: 'Show' },
      files: [{ id: 11 }],
      episodes: [{ id: 101, episodeFileId: 11, seasonNumber: 1, episodeNumber: 1 }],
    });
    stagePlaceholders(config(), [plan]);
    expect(fs.readFileSync(plan.stagingPath, 'utf8')).toBe('playable-placeholder');
    publishPlaceholders(config(), [plan]);
    expect(fs.readFileSync(plan.targetPath, 'utf8')).toBe('playable-placeholder');

    const collision: PlaceholderPlan = { ...plan, stagingPath: `${plan.stagingPath}.again` };
    fs.mkdirSync(path.dirname(collision.stagingPath), { recursive: true });
    fs.copyFileSync(template, collision.stagingPath);
    expect(() => publishPlaceholders(config(), [collision])).toThrow(/already exists/);
  });

  it('only removes regular files contained below the configured root', () => {
    const target = resolveArchivePath(root, path.join('Show', 'Season 01', 'file.mkv'));
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, 'placeholder');
    expect(removeManagedPlaceholder(root, target)).toBe(true);
    expect(removeManagedPlaceholder(root, target)).toBe(false);
    expect(() => removeManagedPlaceholder(root, path.join(temp, 'outside.mkv'))).toThrow(/escaped/);
  });
});