import type { IDatabaseService, ISettingFile } from '@services/database/interface';
import { Preference } from '@services/preferences';
import type { IPreferences } from '@services/preferences/interface';
import { describe, expect, it, vi } from 'vitest';

describe('Attachment cache preferences', () => {
  function createService(stored: Partial<IPreferences>) {
    const settings: Partial<ISettingFile> = {
      analyticsSecrets: { analyticsDefaultsMigrationVersion: 1 },
      preferences: stored as IPreferences,
    };
    const service = new Preference({
      getSetting: <K extends keyof ISettingFile>(key: K) => settings[key],
      setSetting: <K extends keyof ISettingFile>(key: K, value: ISettingFile[K]) => {
        settings[key] = value;
      },
    } as IDatabaseService);
    return { service, settings };
  }

  it('fails closed for missing or invalid settings and persists opt-in changes', async () => {
    const { service, settings } = createService({ autoDownloadConversationAttachments: 'true' as unknown as boolean, attachmentCacheLimitGiB: -5 });
    expect(service.getPreferences()).toMatchObject({ autoDownloadConversationAttachments: false, attachmentCacheLimitGiB: 10 });
    await service.set('autoDownloadConversationAttachments', true);
    await service.set('attachmentCacheLimitGiB', 12);
    expect(settings.preferences).toMatchObject({ autoDownloadConversationAttachments: true, attachmentCacheLimitGiB: 12 });
    await service.reset();
    expect(service.getPreferences()).toMatchObject({ autoDownloadConversationAttachments: false, attachmentCacheLimitGiB: 10 });
  });

  it('never sends invalid budgets or a truthy non-boolean to preference reactions', async () => {
    const { service } = createService({ attachmentCacheLimitGiB: 42 });
    const reaction = vi.fn();
    service.setReactionHandler(reaction);
    for (const value of [0, -1, 1.5, NaN, Infinity, 2 ** 23]) await expect(service.set('attachmentCacheLimitGiB', value)).rejects.toThrow();
    await expect(service.set('autoDownloadConversationAttachments', 1 as unknown as boolean)).rejects.toThrow();
    expect(service.getPreferences()).toMatchObject({ autoDownloadConversationAttachments: false, attachmentCacheLimitGiB: 42 });
    expect(reaction).not.toHaveBeenCalled();
  });
});

describe('Preference analytics default migration', () => {
  it('uses the injected database service while initializing preferences', () => {
    const settings: Partial<ISettingFile> = {
      analyticsSecrets: {},
      preferences: { analyticsEnabled: false } as IPreferences,
    };
    const databaseService = {
      getSetting: vi.fn(<K extends keyof ISettingFile>(key: K) => settings[key]),
      setSetting: vi.fn(<K extends keyof ISettingFile>(key: K, value: ISettingFile[K]) => {
        settings[key] = value;
      }),
    } as unknown as IDatabaseService;

    const preferences = new Preference(databaseService).getPreferences();

    expect(preferences.analyticsEnabled).toBe(true);
    expect(settings.analyticsSecrets?.analyticsDefaultsMigrationVersion).toBe(1);
    expect(settings.preferences?.analyticsEnabled).toBe(true);
  });
});
