import fs from 'node:fs/promises';
import path from 'node:path';

import { isHtmlWiki } from '@/constants/fileNames';
import { logger } from '@services/libs/log';

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && 'code' in error && typeof error.code === 'string';
}

const HTML_WIKI_BACKUP_SUFFIX = '.tidgi-backup-';
// A copy of the previous content lets a bad save be undone without going through git, which is the long term
// history. Saving can happen many times a minute, so only the most recent copies are kept to bound disk usage.
// This is the fallback for callers that have no workspace setting to read, and for workspaces without a value.
export const HTML_WIKI_BACKUP_KEEP_COUNT_DEFAULT = 10;
const writeQueues = new Map<string, Promise<void>>();
let lastBackupTimestamp = 0;

/**
 * Backups are named by timestamp so they can be sorted and pruned. Two saves can land in the same millisecond,
 * so the timestamp is bumped past the previous one instead of read from the clock again; otherwise the later
 * save would overwrite the earlier backup.
 */
function nextBackupTimestamp(): number {
  lastBackupTimestamp = Math.max(Date.now(), lastBackupTimestamp + 1);
  return lastBackupTimestamp;
}

/** Only whole numbers of copies make sense; anything else, including a missing value, means the default. */
export function normalizeHtmlWikiBackupKeepCount(value: unknown): number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : HTML_WIKI_BACKUP_KEEP_COUNT_DEFAULT;
}

/** Only names created by `writeHtmlWikiFile` are removed; anything else beside the wiki file is left alone. */
async function pruneHtmlWikiBackups(resolvedHtmlFile: string, keepCount: number): Promise<void> {
  const directory = path.dirname(resolvedHtmlFile);
  const prefix = `${path.basename(resolvedHtmlFile)}${HTML_WIKI_BACKUP_SUFFIX}`;
  let entries: import('node:fs').Dirent[];
  try {
    entries = await fs.readdir(directory, { withFileTypes: true });
  } catch (error: unknown) {
    logger.warn('Failed to list HTML wiki backups', { directory, error });
    return;
  }
  const staleBackups = entries
    .filter((entry) => entry.isFile() && entry.name.startsWith(prefix) && /^\d+$/.test(entry.name.slice(prefix.length)))
    .sort((a, b) => Number(b.name.slice(prefix.length)) - Number(a.name.slice(prefix.length)))
    .slice(keepCount);
  await Promise.all(
    staleBackups.map(async (backup) => {
      const backupPath = path.join(directory, backup.name);
      try {
        await fs.unlink(backupPath);
      } catch (error: unknown) {
        if (!isNodeError(error) || error.code !== 'ENOENT') {
          logger.warn('Failed to remove an old HTML wiki backup', { backupPath, error });
        }
      }
    }),
  );
}

export async function validateHtmlWikiFile(htmlFileLocation: string): Promise<void> {
  const resolved = path.resolve(htmlFileLocation);
  if (!isHtmlWiki(resolved)) {
    throw new Error(`Not a valid HTML wiki file: ${resolved}`);
  }
  let content: string;
  try {
    content = await fs.readFile(resolved, 'utf-8');
  } catch (error) {
    if (isNodeError(error) && error.code === 'ENOENT') {
      throw new Error(`HTML wiki file does not exist: ${resolved}`);
    }
    throw error;
  }
  if (!content.includes('<html') && !content.includes('<HTML')) {
    throw new Error(`File is not a valid HTML document: ${resolved}`);
  }
}

export async function readHtmlWikiFile(htmlFileLocation: string): Promise<string> {
  const resolved = path.resolve(htmlFileLocation);
  if (!isHtmlWiki(resolved)) {
    throw new Error(`Not a valid HTML wiki file: ${resolved}`);
  }
  let content: string;
  try {
    content = await fs.readFile(resolved, 'utf-8');
  } catch (error) {
    if (isNodeError(error) && error.code === 'ENOENT') {
      throw new Error(`HTML wiki file does not exist: ${resolved}`);
    }
    throw error;
  }
  if (!content.includes('<html') && !content.includes('<HTML')) {
    throw new Error(`File is not a valid HTML document: ${resolved}`);
  }
  return content;
}

async function writeHtmlWikiFileUnchecked(htmlFileLocation: string, content: string, keepCount: number): Promise<void> {
  const resolved = path.resolve(htmlFileLocation);
  if (!isHtmlWiki(resolved)) {
    throw new Error(`Not a valid HTML wiki file: ${resolved}`);
  }
  const backupPath = `${resolved}${HTML_WIKI_BACKUP_SUFFIX}${nextBackupTimestamp()}`;
  const existing = await fs.readFile(resolved, 'utf-8');
  await fs.writeFile(backupPath, existing, 'utf-8');
  const temporaryPath = `${resolved}.tidgi-tmp-${Date.now()}`;
  try {
    await fs.writeFile(temporaryPath, content, 'utf-8');
    await fs.rename(temporaryPath, resolved);
  } finally {
    try {
      await fs.unlink(temporaryPath);
    } catch (error: unknown) {
      // The rename completed before cleanup, so a missing temporary file is
      // expected. Preserve unrelated cleanup failures in the log without
      // masking the write/rename result from the caller.
      if (!isNodeError(error) || error.code !== 'ENOENT') {
        logger.warn('Failed to remove temporary HTML wiki file', { temporaryPath, error });
      }
    }
  }
  await pruneHtmlWikiBackups(resolved, keepCount);
}

/**
 * Writes to the same wiki file run one at a time. Overlapping saves would otherwise share the same temporary
 * and backup file names, and the rename of one could fail or publish a partially written file.
 */
export async function writeHtmlWikiFile(
  htmlFileLocation: string,
  content: string,
  options: { backupKeepCount?: number } = {},
): Promise<void> {
  const resolved = path.resolve(htmlFileLocation);
  const keepCount = normalizeHtmlWikiBackupKeepCount(options.backupKeepCount);
  const previous = writeQueues.get(resolved) ?? Promise.resolve();
  const next = previous.catch(() => undefined).then(() => writeHtmlWikiFileUnchecked(htmlFileLocation, content, keepCount));
  writeQueues.set(resolved, next);
  try {
    await next;
  } finally {
    if (writeQueues.get(resolved) === next) {
      writeQueues.delete(resolved);
    }
  }
}
