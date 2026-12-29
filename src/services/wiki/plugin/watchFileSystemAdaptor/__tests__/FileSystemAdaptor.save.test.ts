import { git, workspace } from '@services/wiki/wikiWorker/services';
import path from 'node:path';
import type { IFileInfo, Tiddler, Wiki } from 'tiddlywiki';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { FileSystemAdaptor } from '../FileSystemAdaptor';

// Mock external attachment utilities
vi.mock('../externalAttachmentUtilities', () => ({
  moveExternalAttachmentIfNeeded: vi.fn().mockResolvedValue(undefined),
  getWikiRootFromTiddlerPath: vi.fn(),
}));

// Mock the workspace service
vi.mock('@services/wiki/wikiWorker/services', () => ({
  workspace: {
    get: vi.fn(),
    getWorkspacesAsList: vi.fn(),
  },
  git: {
    notifyFileChange: vi.fn(),
  },
}));

// Mock TiddlyWiki global
const mockLogger = {
  log: vi.fn(),
  alert: vi.fn(),
};

const mockUtils = {
  Logger: vi.fn(function() {
    return mockLogger;
  }),
  createDirectory: vi.fn(),
  generateTiddlerFileInfo: vi.fn(),
  saveTiddlerToFile: vi.fn(),
  deleteTiddlerFile: vi.fn(),
  cleanupTiddlerFiles: vi.fn(),
  getFileExtensionInfo: vi.fn(() => ({ type: 'application/x-tiddler' })),
};

// Setup TiddlyWiki global
// @ts-expect-error - Setting up global for testing
global.$tw = {
  node: true,
  boot: {
    wikiPath: '/test/wiki',
    wikiTiddlersPath: '/test/wiki/tiddlers',
    files: {} as Record<string, IFileInfo>,
  },
  utils: mockUtils,
};

describe('FileSystemAdaptor - Save Operations', () => {
  let adaptor: FileSystemAdaptor;
  let mockWiki: Wiki;

  beforeEach(() => {
    vi.clearAllMocks();

    // @ts-expect-error - TiddlyWiki global
    global.$tw.boot.files = {};
    // @ts-expect-error - TiddlyWiki global
    global.$tw.boot.wikiPath = '/test/wiki';
    // @ts-expect-error - TiddlyWiki global
    global.$tw.boot.wikiTiddlersPath = '/test/wiki/tiddlers';

    mockWiki = {
      getTiddlerText: vi.fn(() => ''),
      tiddlerExists: vi.fn(() => false),
      addTiddler: vi.fn(),
    } as unknown as Wiki;

    vi.mocked(workspace.get).mockResolvedValue(
      {
        id: 'test-workspace',
        name: 'Test Workspace',
        wikiFolderLocation: '/test/wiki',
      } as Parameters<typeof workspace.get>[0] extends Promise<infer T> ? T : never,
    );

    vi.mocked(workspace.getWorkspacesAsList).mockResolvedValue([]);

    adaptor = new FileSystemAdaptor({
      wiki: mockWiki,
      // @ts-expect-error - TiddlyWiki global
      boot: global.$tw.boot,
    });
  });

  describe('saveTiddler - Callback Mode', () => {
    it('notifies Git with the workspace root for simplified root storage', async () => {
      // @ts-expect-error - TiddlyWiki global
      global.$tw.boot.wikiTiddlersPath = '/test/wiki';
      adaptor = new FileSystemAdaptor({
        wiki: mockWiki,
        // @ts-expect-error - TiddlyWiki global
        boot: global.$tw.boot,
      });
      const fileInfo: IFileInfo = {
        filepath: '/test/wiki/note.tid',
        type: 'application/x-tiddler',
        hasMetaFile: false,
      };
      mockUtils.generateTiddlerFileInfo.mockReturnValue(fileInfo);
      mockUtils.saveTiddlerToFile.mockImplementation((_t, _f, callback) => {
        callback(null, fileInfo);
      });
      mockUtils.cleanupTiddlerFiles.mockImplementation((_options, callback) => {
        callback(null, fileInfo);
      });

      await adaptor.saveTiddler({ fields: { title: 'Note' } } as Tiddler, vi.fn());

      await vi.waitFor(() => {
        expect(git.notifyFileChange).toHaveBeenCalledWith(path.resolve('/test/wiki'), { onlyWhenGitLogOpened: true });
      });
    });

    it('should save tiddler and call callback on success', async () => {
      const tiddler: Tiddler = {
        fields: { title: 'TestTiddler', text: 'Test content' },
      } as Tiddler;

      const fileInfo: IFileInfo = {
        filepath: '/test/wiki/tiddlers/test.tid',
        type: 'application/x-tiddler',
        hasMetaFile: false,
      };

      mockUtils.generateTiddlerFileInfo.mockReturnValue(fileInfo);
      mockUtils.saveTiddlerToFile.mockImplementation((_t, _f, cb) => {
        cb(null, fileInfo);
      });
      mockUtils.cleanupTiddlerFiles.mockImplementation((_opts, cb) => {
        cb(null, fileInfo);
      });

      const callback = vi.fn();

      await adaptor.saveTiddler(tiddler, callback);

      expect(callback).toHaveBeenCalledWith(
        null,
        expect.objectContaining({
          filepath: '/test/wiki/tiddlers/test.tid',
        }),
      );
      // @ts-expect-error - TiddlyWiki global
      expect(global.$tw.boot.files['TestTiddler']).toBeDefined();
      // @ts-expect-error - TiddlyWiki global
      expect(global.$tw.boot.files['TestTiddler'].isEditableFile).toBe(true);
    });

    it('should call callback with error when getTiddlerFileInfo returns null', async () => {
      const tiddler: Tiddler = {
        fields: { title: 'TestTiddler' },
      } as Tiddler;

      mockUtils.generateTiddlerFileInfo.mockReturnValue(null);

      const callback = vi.fn();

      await expect(adaptor.saveTiddler(tiddler, callback)).rejects.toThrow(
        'No fileInfo returned from getTiddlerFileInfo',
      );

      expect(callback).toHaveBeenCalledWith(
        expect.objectContaining({
          message: 'No fileInfo returned from getTiddlerFileInfo',
        }),
      );
    });

    it('should call callback with error when saveTiddlerToFile fails', async () => {
      const tiddler: Tiddler = {
        fields: { title: 'TestTiddler' },
      } as Tiddler;

      mockUtils.generateTiddlerFileInfo.mockReturnValue({
        filepath: '/test/wiki/tiddlers/test.tid',
        type: 'application/x-tiddler',
        hasMetaFile: false,
      });

      const saveError = new Error('File write failed');
      mockUtils.saveTiddlerToFile.mockImplementation((_t, _f, cb) => {
        cb(saveError);
      });

      const callback = vi.fn();

      await expect(adaptor.saveTiddler(tiddler, callback)).rejects.toThrow();

      expect(callback).toHaveBeenCalledWith(expect.any(Error));
    });

    it('should handle cleanup errors', async () => {
      const tiddler: Tiddler = {
        fields: { title: 'TestTiddler' },
      } as Tiddler;

      const fileInfo: IFileInfo = {
        filepath: '/test/wiki/tiddlers/test.tid',
        type: 'application/x-tiddler',
        hasMetaFile: false,
      };

      mockUtils.generateTiddlerFileInfo.mockReturnValue(fileInfo);
      mockUtils.saveTiddlerToFile.mockImplementation((_t, _f, cb) => {
        cb(null, fileInfo);
      });
      mockUtils.cleanupTiddlerFiles.mockImplementation((_opts, cb) => {
        cb(new Error('Cleanup failed'));
      });

      const callback = vi.fn();

      await expect(adaptor.saveTiddler(tiddler, callback)).rejects.toThrow('Cleanup failed');
      expect(callback).toHaveBeenCalledWith(expect.any(Error));
    });
  });

  describe('saveTiddler - Required Callback', () => {
    it('should resolve successfully with callback', async () => {
      const tiddler: Tiddler = {
        fields: { title: 'TestTiddler' },
      } as Tiddler;

      const fileInfo: IFileInfo = {
        filepath: '/test/wiki/tiddlers/test.tid',
        type: 'application/x-tiddler',
        hasMetaFile: false,
      };

      mockUtils.generateTiddlerFileInfo.mockReturnValue(fileInfo);
      mockUtils.saveTiddlerToFile.mockImplementation((_t, _f, cb) => {
        cb(null, fileInfo);
      });
      mockUtils.cleanupTiddlerFiles.mockImplementation((_opts, cb) => {
        cb(null, fileInfo);
      });

      await expect(adaptor.saveTiddler(tiddler, vi.fn())).resolves.toBeUndefined();
      // @ts-expect-error - TiddlyWiki global
      expect(global.$tw.boot.files['TestTiddler']).toBeDefined();
    });

    it('should reject when getTiddlerFileInfo returns null', async () => {
      const tiddler: Tiddler = {
        fields: { title: 'TestTiddler' },
      } as Tiddler;

      mockUtils.generateTiddlerFileInfo.mockReturnValue(null);

      await expect(adaptor.saveTiddler(tiddler, vi.fn())).rejects.toThrow(
        'No fileInfo returned from getTiddlerFileInfo',
      );
    });

    it('should reject when saveTiddlerToFile fails', async () => {
      const tiddler: Tiddler = {
        fields: { title: 'TestTiddler' },
      } as Tiddler;

      mockUtils.generateTiddlerFileInfo.mockReturnValue({
        filepath: '/test/wiki/tiddlers/test.tid',
        type: 'application/x-tiddler',
        hasMetaFile: false,
      });

      mockUtils.saveTiddlerToFile.mockImplementation((_t, _f, cb) => {
        cb(new Error('Write failed'));
      });

      await expect(adaptor.saveTiddler(tiddler, vi.fn())).rejects.toThrow();
    });

    it('should preserve isEditableFile from existing fileInfo', async () => {
      const tiddler: Tiddler = {
        fields: { title: 'TestTiddler' },
      } as Tiddler;

      const fileInfo: IFileInfo = {
        filepath: '/test/wiki/tiddlers/test.tid',
        type: 'application/x-tiddler',
        hasMetaFile: false,
        isEditableFile: false,
      };

      mockUtils.generateTiddlerFileInfo.mockReturnValue(fileInfo);
      mockUtils.saveTiddlerToFile.mockImplementation((_t, _f, cb) => {
        cb(null, fileInfo);
      });
      mockUtils.cleanupTiddlerFiles.mockImplementation((_opts, cb) => {
        cb(null, fileInfo);
      });

      await adaptor.saveTiddler(tiddler, vi.fn());

      // @ts-expect-error - TiddlyWiki global
      expect(global.$tw.boot.files['TestTiddler'].isEditableFile).toBe(false);
    });
  });

  describe('saveTiddler - File Lock Retry', () => {
    it('should force .tid extension for tiddlers with _canonical_uri', async () => {
      const tiddler: Tiddler = {
        fields: {
          title: 'TestImage.gif',
          type: 'image/gif',
          _canonical_uri: 'files/TestImage.gif',
        },
      } as unknown as Tiddler;

      const fileInfo: IFileInfo = {
        filepath: '/test/wiki/tiddlers/TestImage.gif.tid',
        type: 'application/x-tiddler',
        hasMetaFile: false,
      };

      mockUtils.generateTiddlerFileInfo.mockReturnValue(fileInfo);
      mockUtils.saveTiddlerToFile.mockImplementation((_t, _f, cb) => {
        cb(null, fileInfo);
      });
      mockUtils.cleanupTiddlerFiles.mockImplementation((_opts, cb) => {
        cb(null, fileInfo);
      });

      await adaptor.saveTiddler(tiddler, vi.fn());

      // Verify that generateTiddlerFileInfo was called with .tid extension filter
      expect(mockUtils.generateTiddlerFileInfo).toHaveBeenCalledWith(
        tiddler,
        expect.objectContaining({
          extFilters: ['.tid'],
        }),
      );
    });

    it('should retry on EBUSY error', async () => {
      const tiddler: Tiddler = {
        fields: { title: 'TestTiddler' },
      } as Tiddler;

      const fileInfo: IFileInfo = {
        filepath: '/test/wiki/tiddlers/test.tid',
        type: 'application/x-tiddler',
        hasMetaFile: false,
      };

      mockUtils.generateTiddlerFileInfo.mockReturnValue(fileInfo);

      let attemptCount = 0;
      mockUtils.saveTiddlerToFile.mockImplementation((_t, _f, cb) => {
        attemptCount++;
        if (attemptCount < 3) {
          const error: NodeJS.ErrnoException = new Error('File is busy');
          error.code = 'EBUSY';
          cb(error);
        } else {
          cb(null, fileInfo);
        }
      });

      mockUtils.cleanupTiddlerFiles.mockImplementation((_opts, cb) => {
        cb(null, fileInfo);
      });

      const callback = vi.fn();

      await adaptor.saveTiddler(tiddler, callback);

      expect(attemptCount).toBeGreaterThan(1);
      expect(callback).toHaveBeenCalledWith(null, expect.any(Object));
      expect(mockLogger.log).toHaveBeenCalledWith(
        expect.stringContaining('is locked'),
      );
    });

    it('should retry on EPERM error', async () => {
      const tiddler: Tiddler = {
        fields: { title: 'TestTiddler' },
      } as Tiddler;

      const fileInfo: IFileInfo = {
        filepath: '/test/wiki/tiddlers/test.tid',
        type: 'application/x-tiddler',
        hasMetaFile: false,
      };

      mockUtils.generateTiddlerFileInfo.mockReturnValue(fileInfo);

      let attemptCount = 0;
      mockUtils.saveTiddlerToFile.mockImplementation((_t, _f, cb) => {
        attemptCount++;
        if (attemptCount < 2) {
          const error: NodeJS.ErrnoException = new Error('Permission denied');
          error.code = 'EPERM';
          cb(error);
        } else {
          cb(null, fileInfo);
        }
      });

      mockUtils.cleanupTiddlerFiles.mockImplementation((_opts, cb) => {
        cb(null, fileInfo);
      });

      await adaptor.saveTiddler(tiddler, vi.fn());

      expect(attemptCount).toBe(2);
    });

    it('should give up after max retries on persistent lock', async () => {
      const tiddler: Tiddler = {
        fields: { title: 'TestTiddler' },
      } as Tiddler;

      mockUtils.generateTiddlerFileInfo.mockReturnValue({
        filepath: '/test/wiki/tiddlers/test.tid',
        type: 'application/x-tiddler',
        hasMetaFile: false,
      });

      const attemptTimes: number[] = [];
      const callback = vi.fn();
      const message = 'Failed to save "TestTiddler": File is locked';
      mockUtils.saveTiddlerToFile.mockImplementation((_t, _f, cb) => {
        attemptTimes.push(Date.now());
        const error: NodeJS.ErrnoException = new Error('File is locked');
        error.code = 'EBUSY';
        cb(error);
      });

      vi.useFakeTimers({ now: 0, toFake: ['Date', 'setTimeout', 'clearTimeout'] });
      try {
        await Promise.all([
          expect(adaptor.saveTiddler(tiddler, callback)).rejects.toThrow(message),
          vi.runAllTimersAsync(),
        ]);
      } finally {
        vi.useRealTimers();
      }

      // Immediate first attempt, then 50 ms doubling up to the 2 s cap.
      expect(attemptTimes).toEqual([0, 50, 150, 350, 750, 1550, 3150, 5150, 7150, 9150]);
      expect(callback).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ message }));
      expect(mockWiki.addTiddler).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        title: '$:/temp/filesystem/error/TestTiddler',
        'error-type': 'file-save-error',
        text: expect.stringContaining(`after 10 retries.\n\nError: ${message}`),
      }));
    });

    it('should not retry on non-lock errors', async () => {
      const tiddler: Tiddler = {
        fields: { title: 'TestTiddler' },
      } as Tiddler;

      mockUtils.generateTiddlerFileInfo.mockReturnValue({
        filepath: '/test/wiki/tiddlers/test.tid',
        type: 'application/x-tiddler',
        hasMetaFile: false,
      });

      const diskFullError = new Error('Disk full');
      mockUtils.saveTiddlerToFile.mockImplementation((_t, _f, cb) => {
        cb(diskFullError);
      });

      await expect(adaptor.saveTiddler(tiddler, vi.fn())).rejects.toThrow();

      // Should only try once for non-lock errors
      expect(mockUtils.saveTiddlerToFile).toHaveBeenCalledTimes(1);
      expect(mockWiki.addTiddler).toHaveBeenCalled(); // Error notification created
    });

    it('should create error notification with correct details', async () => {
      const tiddler: Tiddler = {
        fields: { title: 'TestTiddler' },
      } as Tiddler;

      mockUtils.generateTiddlerFileInfo.mockReturnValue({
        filepath: '/test/wiki/tiddlers/test.tid',
        type: 'application/x-tiddler',
        hasMetaFile: false,
      });

      mockUtils.saveTiddlerToFile.mockImplementation((_t, _f, cb) => {
        cb(new Error('Test error'));
      });

      await expect(adaptor.saveTiddler(tiddler, vi.fn())).rejects.toThrow();

      expect(mockWiki.addTiddler).toHaveBeenCalledWith(
        expect.objectContaining({
          title: '$:/temp/filesystem/error/TestTiddler',
          tags: ['$:/tags/Alert'],
          'error-type': 'file-save-error',
          'original-title': 'TestTiddler',
          text: expect.stringContaining('Failed to save tiddler "TestTiddler"'),
        }),
      );
    });
  });
});
