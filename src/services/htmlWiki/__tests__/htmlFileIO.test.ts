import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { wikiWorkspaceDefaultValues } from '@services/workspaces/interface';

import { HTML_WIKI_BACKUP_KEEP_COUNT_DEFAULT, normalizeHtmlWikiBackupKeepCount } from '../htmlFileIO';
import { readHtmlWikiFile, validateHtmlWikiFile, writeHtmlWikiFile } from '../htmlFileIO';

const listBackups = async (directory: string): Promise<string[]> =>
  (await fs.readdir(directory)).filter(name => name.startsWith('wiki.html.tidgi-backup-') && /^\d+$/.test(name.slice('wiki.html.tidgi-backup-'.length))).sort();

const readVersions = async (directory: string, backups: string[]): Promise<Array<string | undefined>> =>
  Promise.all(backups.map(async backup => (await fs.readFile(path.join(directory, backup), 'utf-8')).match(/version \d+/)?.[0]));

describe('htmlFileIO', () => {
  let tempDir: string;
  let htmlPath: string;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tidgi-html-wiki-'));
    htmlPath = path.join(tempDir, 'wiki.html');
    await fs.writeFile(htmlPath, '<html><body>hello</body></html>', 'utf-8');
  });

  afterEach(async () => {
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  it('validates and reads html wiki files', async () => {
    await expect(validateHtmlWikiFile(htmlPath)).resolves.toBeUndefined();
    await expect(readHtmlWikiFile(htmlPath)).resolves.toContain('hello');
  });

  it('writes html atomically', async () => {
    await writeHtmlWikiFile(htmlPath, '<html><body>updated</body></html>');
    await expect(readHtmlWikiFile(htmlPath)).resolves.toContain('updated');
  });

  it('keeps a backup of the previous content on every write', async () => {
    await writeHtmlWikiFile(htmlPath, '<html><body>updated</body></html>');
    const backups = await listBackups(tempDir);
    expect(backups).toHaveLength(1);
    await expect(fs.readFile(path.join(tempDir, backups[0]), 'utf-8')).resolves.toContain('hello');
  });

  it('keeps only the most recent backups', async () => {
    for (let version = 1; version <= 12; version += 1) {
      await writeHtmlWikiFile(htmlPath, `<html><body>version ${version}</body></html>`);
    }

    const backups = await listBackups(tempDir);
    expect(backups).toHaveLength(10);
    // Each backup holds the content from before its save, oldest first.
    expect(await readVersions(tempDir, backups)).toEqual([
      'version 2',
      'version 3',
      'version 4',
      'version 5',
      'version 6',
      'version 7',
      'version 8',
      'version 9',
      'version 10',
      'version 11',
    ]);
    await expect(readHtmlWikiFile(htmlPath)).resolves.toContain('version 12');
  });

  it('keeps the number of backups asked for, and none when asked for zero', async () => {
    const saveTwice = async (keepCount: number): Promise<void> => {
      await writeHtmlWikiFile(htmlPath, '<html><body>first</body></html>', { backupKeepCount: keepCount });
      await writeHtmlWikiFile(htmlPath, '<html><body>second</body></html>', { backupKeepCount: keepCount });
    };

    await saveTwice(1);
    // The second save backs up what the first one wrote; that is the only copy left.
    expect(await fs.readFile(path.join(tempDir, (await listBackups(tempDir))[0]), 'utf-8')).toBe('<html><body>first</body></html>');
    await expect(readHtmlWikiFile(htmlPath)).resolves.toContain('second');

    await saveTwice(0);
    expect(await listBackups(tempDir)).toHaveLength(0);
    await expect(readHtmlWikiFile(htmlPath)).resolves.toContain('second');
  });

  it('falls back to the default count for values that are not a count', () => {
    for (const value of [undefined, -1, 2.5, Number.NaN, '3']) {
      expect(normalizeHtmlWikiBackupKeepCount(value)).toBe(HTML_WIKI_BACKUP_KEEP_COUNT_DEFAULT);
    }
    expect(normalizeHtmlWikiBackupKeepCount(0)).toBe(0);
    // The settings form starts from the workspace default, so it must show the count actually used.
    expect(wikiWorkspaceDefaultValues.htmlBackupKeepCount).toBe(HTML_WIKI_BACKUP_KEEP_COUNT_DEFAULT);
  });

  it('prunes backups left behind by earlier versions without touching other files', async () => {
    const legacyNames = Array.from({ length: 15 }, (_, index) => `wiki.html.tidgi-backup-${Date.now() - 1000 * (index + 1)}`);
    await Promise.all(legacyNames.map(name => fs.writeFile(path.join(tempDir, name), '<html><body>legacy</body></html>', 'utf-8')));
    await fs.writeFile(path.join(tempDir, 'wiki.html.tidgi-backup-notes'), 'not a backup', 'utf-8');
    await fs.writeFile(path.join(tempDir, 'other.html.tidgi-backup-1'), 'another wiki', 'utf-8');
    await fs.writeFile(path.join(tempDir, 'wiki.html.tidgi-tmp-1'), 'temporary file', 'utf-8');

    await writeHtmlWikiFile(htmlPath, '<html><body>updated</body></html>');

    const remaining = (await fs.readdir(tempDir)).sort();
    const remainingLegacy = legacyNames.filter(name => remaining.includes(name));
    expect(remainingLegacy).toHaveLength(9);
    expect(legacyNames.slice(0, 9)).toEqual(remainingLegacy);
    expect(remaining).toContain('wiki.html.tidgi-backup-notes');
    expect(remaining).toContain('other.html.tidgi-backup-1');
    expect(remaining).toContain('wiki.html.tidgi-tmp-1');
  });

  it('runs overlapping writes to the same file one at a time', async () => {
    await Promise.all([writeHtmlWikiFile(htmlPath, '<html><body>first</body></html>'), writeHtmlWikiFile(htmlPath, '<html><body>second</body></html>')]);

    // Calls are carried out in the order they were made, so each one backs up what the previous one wrote.
    await expect(readHtmlWikiFile(htmlPath)).resolves.toContain('second');
    const backups = await listBackups(tempDir);
    expect(backups).toHaveLength(2);
    expect(await Promise.all(backups.map(backup => fs.readFile(path.join(tempDir, backup), 'utf-8')))).toEqual([
      '<html><body>hello</body></html>',
      '<html><body>first</body></html>',
    ]);
    expect((await fs.readdir(tempDir)).some(name => name.includes('.tidgi-tmp-'))).toBe(false);
  });

  it('rejects non-html extensions', async () => {
    const txtPath = path.join(tempDir, 'notes.txt');
    await fs.writeFile(txtPath, '<html></html>', 'utf-8');
    await expect(validateHtmlWikiFile(txtPath)).rejects.toThrow(/Not a valid HTML wiki file/);
  });
});
