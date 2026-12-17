import { BehaviorSubject } from 'rxjs';
import type { DeviceNetworkSettingsStore } from './index';
import type { DeviceSyncReport, SyncResult } from './interface';

export class DeviceSync {
  public readonly reports = new BehaviorSubject<Record<string, DeviceSyncReport>>({});
  private readonly active = new Map<string, Promise<SyncResult>>();

  constructor(private readonly store: DeviceNetworkSettingsStore) {}

  public async update(peerId: string, change: DeviceSyncReport) {
    const reports = this.reports.value;
    const report = { ...reports[peerId], ...change };
    this.reports.next({ ...reports, [peerId]: report });
    await this.store.update(settings => {
      settings.syncReports = { ...settings.syncReports, [peerId]: { ...report, running: undefined } };
    });
  }

  public run(peerId: string, automatic: boolean, sync: () => Promise<SyncResult>) {
    const active = this.active.get(peerId);
    if (active) return active;
    const operation = this.perform(peerId, automatic, sync).finally(() => this.active.delete(peerId));
    this.active.set(peerId, operation);
    return operation;
  }

  private async perform(peerId: string, automatic: boolean, sync: () => Promise<SyncResult>) {
    await this.update(peerId, { running: true, attemptedAt: Date.now(), error: undefined, result: undefined });
    try {
      const result = await sync();
      await this.update(peerId, {
        running: false,
        result,
        ...(automatic && result.complete && { lastAutomaticAt: result.syncedAt }),
      });
      return result;
    } catch (error) {
      await this.update(peerId, { running: false, error: error instanceof Error ? error.message : String(error) });
      throw error;
    }
  }
}
