import fs from 'node:fs';
import path from 'node:path';
import { stripTrailingSlashes } from './integration-url';
import type { SonarrEpisode, SonarrEpisodeFile, SonarrSeries } from './arr';
import type { ArchivePlaceholderConfig } from './settings';

export interface PlaceholderPlan {
  originalFileId: number;
  originalPath: string | null;
  originalRelativePath: string | null;
  episodeIds: number[];
  relativePath: string;
  targetPath: string;
  plexPath: string | null;
  stagingPath: string;
}

const WINDOWS_RESERVED = /[<>:"/\\|?*\u0000-\u001f]/g;

export function safePathSegment(value: string): string {
  const cleaned = value.replace(WINDOWS_RESERVED, ' ').replace(/\s+/g, ' ').trim()
    .replace(/[. ]+$/g, '');
  return (cleaned || 'Unknown').slice(0, 120);
}

function contained(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative !== '' && !relative.startsWith(`..${path.sep}`) && relative !== '..' &&
    !path.isAbsolute(relative);
}

/** Limit web-admin path changes to locations authorized by the host operator. */
export function validateArchivePathSettings(config: ArchivePlaceholderConfig): void {
  const root = path.resolve(process.env.ARCHIVE_ALLOWED_ROOT || '/archive');
  const templateRoot = path.resolve(process.env.ARCHIVE_TEMPLATE_ROOT || '/placeholder');
  const requestedRoot = path.resolve(config.archiveRoot);
  if (!path.isAbsolute(config.archiveRoot) ||
      (path.relative(root, requestedRoot) !== '' && !contained(root, requestedRoot))) {
    throw new Error('Archive root must be inside the operator-configured archive directory');
  }
  if (!path.isAbsolute(config.templatePath) || !contained(templateRoot, path.resolve(config.templatePath))) {
    throw new Error('Placeholder template must be inside the operator-configured template directory');
  }
}

export function resolveArchivePath(root: string, relativePath: string): string {
  if (!path.isAbsolute(root)) throw new Error('Archive root must be an absolute path');
  if (!relativePath || path.isAbsolute(relativePath)) throw new Error('Invalid archive relative path');
  const normalized = path.normalize(relativePath);
  if (normalized.split(path.sep).includes('..')) throw new Error('Archive path traversal rejected');
  const resolvedRoot = path.resolve(root);
  const target = path.resolve(resolvedRoot, normalized);
  if (!contained(resolvedRoot, target)) throw new Error('Archive path escapes configured root');
  return target;
}

export function validatePlaceholderConfig(config: ArchivePlaceholderConfig): void {
  if (!config.enabled) return;
  const template = checkExistingPath(config.templatePath);
  if (!template?.isFile() || template.size === 0) {
    throw new Error('Placeholder template must be a non-empty file');
  }
  ensureDirectory(config.archiveRoot);
  fs.accessSync(config.archiveRoot, fs.constants.R_OK | fs.constants.W_OK);
}

function walkAbsolute(value: string, createDirectories: boolean): fs.Stats | undefined {
  if (!path.isAbsolute(value)) throw new Error('Archive paths must be absolute');
  const absolute = path.resolve(value);
  let cursor = path.parse(absolute).root;
  const segments = absolute.slice(cursor.length).split(path.sep).filter(Boolean);
  let stat = fs.lstatSync(cursor, { throwIfNoEntry: false });
  for (const segment of segments) {
    if (!stat?.isDirectory() || stat.isSymbolicLink()) throw new Error('Invalid archive directory');
    cursor = path.join(cursor, segment);
    stat = fs.lstatSync(cursor, { throwIfNoEntry: false });
    if (!stat && createDirectories) {
      fs.mkdirSync(cursor);
      stat = fs.lstatSync(cursor);
    }
    if (!stat) return undefined;
    if (stat.isSymbolicLink()) throw new Error('Archive symlink rejected');
  }
  return stat;
}

const checkExistingPath = (value: string) => walkAbsolute(value, false);

function ensureDirectory(directory: string): void {
  if (!walkAbsolute(directory, true)?.isDirectory()) throw new Error('Invalid archive directory');
}

const safeRunId = (value: string) => /^[a-z0-9][a-z0-9-]{0,79}$/i.test(value);

function stagingDirectory(root: string, stagingPath: string): string {
  const stagingRoot = resolveArchivePath(root, '.staging');
  const directory = path.dirname(stagingPath);
  if (!path.isAbsolute(stagingPath) || path.relative(stagingRoot, path.dirname(directory)) !== '' ||
      !safeRunId(path.basename(directory)) || path.resolve(stagingPath) !== stagingPath) {
    throw new Error('Invalid archive staging path');
  }
  return directory;
}

function validatePlan(root: string, plan: PlaceholderPlan): void {
  const target = resolveArchivePath(root, plan.relativePath);
  const stagingRoot = resolveArchivePath(root, '.staging');
  if (target !== plan.targetPath || path.relative(stagingRoot, target) === '' || contained(stagingRoot, target)) {
    throw new Error('Invalid archive target path');
  }
  stagingDirectory(root, plan.stagingPath);
}

function episodeToken(episodes: SonarrEpisode[]): string {
  const sorted = [...episodes].sort((a, b) =>
    (a.seasonNumber ?? 0) - (b.seasonNumber ?? 0) ||
    (a.episodeNumber ?? 0) - (b.episodeNumber ?? 0));
  const first = sorted[0];
  const season = String(first.seasonNumber ?? 0).padStart(2, '0');
  const numbers = sorted.map((episode) => `E${String(episode.episodeNumber ?? 0).padStart(2, '0')}`);
  return `S${season}${numbers.join('-')}`;
}

function portableSegments(value: string): string[] {
  return value.replace(/\\/g, '/').split('/').filter(Boolean);
}

function seriesFolderName(series: SonarrSeries): string {
  const segments = series.path ? portableSegments(series.path) : [];
  return safePathSegment(segments.at(-1) ?? series.title);
}

function relativeFilePath(series: SonarrSeries, file: SonarrEpisodeFile): string | null {
  if (file.relativePath) return file.relativePath.replace(/\\/g, '/');
  if (!series.path || !file.path) return null;
  const seriesPath = stripTrailingSlashes(series.path.replace(/\\/g, '/'));
  const filePath = file.path.replace(/\\/g, '/');
  const prefix = `${seriesPath}/`;
  if (!filePath.toLocaleLowerCase().startsWith(prefix.toLocaleLowerCase())) return null;
  return filePath.slice(prefix.length);
}

function originalSubfolders(
  series: SonarrSeries,
  file: SonarrEpisodeFile,
  seasonNumber: number
): string[] {
  const relative = relativeFilePath(series, file);
  if (!relative) return [`Season ${String(seasonNumber).padStart(2, '0')}`];
  if (relative.startsWith('/') || /^[A-Za-z]:\//.test(relative)) {
    throw new Error(`Episode file ${file.id} has an absolute relative path`);
  }
  const segments = portableSegments(relative);
  if (segments.some((segment) => segment === '.' || segment === '..')) {
    throw new Error(`Episode file ${file.id} has an invalid relative path`);
  }
  const directories = segments.slice(0, -1).map(safePathSegment);
  return directories.length > 0
    ? directories
    : [`Season ${String(seasonNumber).padStart(2, '0')}`];
}

export function buildPlaceholderPlans(input: {
  config: ArchivePlaceholderConfig;
  runId: string;
  series: SonarrSeries;
  files: SonarrEpisodeFile[];
  episodes: SonarrEpisode[];
}): PlaceholderPlan[] {
  const { config, runId, series, files, episodes } = input;
  if (!safeRunId(runId)) throw new Error('Invalid archive run ID');
  validatePlaceholderConfig(config);
  const extension = path.extname(config.templatePath) || '.mkv';
  const seriesFolder = seriesFolderName(series);
  const filenameBase = safePathSegment(series.title);
  return files.map((file) => {
    if (!Number.isSafeInteger(file.id) || file.id <= 0) throw new Error('Invalid archive file ID');
    const mapped = episodes.filter((episode) => episode.episodeFileId === file.id);
    if (mapped.length === 0) throw new Error(`Episode file ${file.id} has no episodes`);
    if (mapped.some((episode) => episode.seasonNumber == null || episode.episodeNumber == null)) {
      throw new Error(`Episode file ${file.id} lacks season/episode numbers`);
    }
    const seasonNumber = mapped[0].seasonNumber!;
    if (mapped.some((episode) => episode.seasonNumber !== seasonNumber)) {
      throw new Error(`Episode file ${file.id} spans multiple seasons`);
    }
    const filename = `${filenameBase} - ${episodeToken(mapped)} - Archived${extension}`;
    const relativePath = path.join(
      seriesFolder,
      ...originalSubfolders(series, file, seasonNumber),
      filename
    );
    const targetPath = resolveArchivePath(config.archiveRoot, relativePath);
    const plexPath = config.plexArchiveRoot
      ? path.posix.join(config.plexArchiveRoot.replace(/\\/g, '/'),
          relativePath.split(path.sep).join('/'))
      : null;
    return {
      originalFileId: file.id,
      originalPath: file.path ?? null,
      originalRelativePath: file.relativePath ?? null,
      episodeIds: mapped.map((episode) => episode.id).sort((a, b) => a - b),
      relativePath,
      targetPath,
      plexPath,
      stagingPath: resolveArchivePath(config.archiveRoot,
        path.join('.staging', runId, `${file.id}${extension}`)),
    };
  });
}

export function stagePlaceholders(
  config: ArchivePlaceholderConfig,
  plans: PlaceholderPlan[]
): void {
  validatePlaceholderConfig(config);
  if (!config.enabled) throw new Error('Archive placeholders are disabled');
  for (const plan of plans) {
    validatePlan(config.archiveRoot, plan);
    if (checkExistingPath(plan.targetPath)) {
      throw new Error(`Archive target already exists: ${plan.relativePath}`);
    }
    ensureDirectory(stagingDirectory(config.archiveRoot, plan.stagingPath));
    fs.copyFileSync(config.templatePath, plan.stagingPath, fs.constants.COPYFILE_EXCL);
  }
}

export function publishPlaceholders(
  config: ArchivePlaceholderConfig,
  plans: PlaceholderPlan[]
): void {
  for (const plan of plans) {
    validatePlan(config.archiveRoot, plan);
    if (!checkExistingPath(plan.stagingPath)?.isFile()) throw new Error('Invalid staged placeholder');
    ensureDirectory(path.dirname(plan.targetPath));
    if (checkExistingPath(plan.targetPath)) {
      throw new Error(`Archive target already exists: ${plan.relativePath}`);
    }
  }
  for (const plan of plans) {
    // Atomically create the target without replacing an entry created since preflight.
    fs.linkSync(plan.stagingPath, plan.targetPath);
    fs.unlinkSync(plan.stagingPath);
  }
  cleanupStaging(config.archiveRoot, plans[0]?.stagingPath);
}

export function cleanupStaging(root: string, stagingPath?: string): void {
  if (!stagingPath) return;
  const runDirectory = stagingDirectory(root, stagingPath);
  const stat = checkExistingPath(runDirectory);
  if (!stat) return;
  if (!stat.isDirectory()) throw new Error('Invalid archive staging directory');
  fs.rmSync(runDirectory, { recursive: true, force: true });
}

export function removeManagedPlaceholder(root: string, placeholderPath: string): boolean {
  const resolvedRoot = path.resolve(root);
  const target = path.resolve(placeholderPath);
  if (!contained(resolvedRoot, target)) throw new Error('Placeholder removal escaped archive root');
  if (!checkExistingPath(resolvedRoot)?.isDirectory()) {
    throw new Error('Archive root is missing or is a symlink');
  }
  const targetStat = checkExistingPath(target);
  if (!targetStat) return false;
  if (!targetStat.isFile()) {
    throw new Error('Refusing to remove a non-file archive entry');
  }
  fs.unlinkSync(target);
  let directory = path.dirname(target);
  while (directory !== resolvedRoot && contained(resolvedRoot, directory)) {
    if (fs.readdirSync(directory).length > 0) break;
    fs.rmdirSync(directory);
    directory = path.dirname(directory);
  }
  return true;
}