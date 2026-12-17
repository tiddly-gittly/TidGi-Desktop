import type { DeviceNetworkSettingsStore } from './index';
import type { Device, DeviceName } from './interface';

export const deviceNamesMethod = {
  method: 'tidgi.devices.names',
  assertParameters(value: unknown) {
    if (!Array.isArray(value) || !value.every(id => typeof id === 'string')) throw new Error('Invalid peer IDs');
  },
};

export class DeviceDirectory {
  private names: Record<string, DeviceName> = {};

  constructor(private readonly store: DeviceNetworkSettingsStore, private readonly notify: () => void) {}

  public load(names: Record<string, DeviceName> = {}) {
    this.names = names;
  }

  public display(device: Device): Device {
    const alias = this.names[device.peerId];
    return alias ? { ...device, displayName: alias.name } : device;
  }

  public select(ids: string[]) {
    return Object.fromEntries(ids.filter(id => Object.hasOwn(this.names, id)).map(id => [id, this.names[id]]));
  }

  public async rename(peerId: string, name: string) {
    const updatedAt = Math.max(Date.now(), (this.names[peerId]?.updatedAt ?? 0) + 1);
    await this.merge({ [peerId]: { name: name.trim(), updatedAt } }, [peerId]);
  }

  public async merge(incoming: Record<string, DeviceName>, ids: string[]) {
    const changes = ids.filter(id => {
      const next = incoming[id];
      const current = this.names[id];
      return typeof next?.name === 'string' && next.name.trim() && Number.isSafeInteger(next.updatedAt) &&
        (!current || next.updatedAt > current.updatedAt || (next.updatedAt === current.updatedAt && next.name > current.name));
    });
    if (!changes.length) return;
    for (const id of changes) this.names[id] = incoming[id];
    await this.store.update(settings => {
      settings.deviceNames = { ...this.names };
    }, true);
    this.notify();
  }
}
