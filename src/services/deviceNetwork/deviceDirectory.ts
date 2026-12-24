import { randomUUID } from 'node:crypto';
import type { DeviceNetworkSettingsStore } from './index';
import type { Device, DeviceName, DirectoryDevice, MobileProfile } from './interface';

export const profileMethod = {
  method: 'memeloop.devices.profile',
  assertParameters(value: unknown) {
    if (value !== null) throw new Error('Unexpected device profile parameters');
  },
};

export const deviceNamesMethod = {
  method: 'tidgi.devices.names',
  assertParameters(value: unknown) {
    if (!Array.isArray(value) || !value.every(id => typeof id === 'string')) throw new Error('Invalid peer IDs');
  },
};

export class DeviceDirectory {
  private names: Record<string, DeviceName> = {};
  private profiles: Record<string, MobileProfile> = {};
  private readonly groupNames = new Map<string, DeviceName>();

  constructor(private readonly store: DeviceNetworkSettingsStore, private readonly notify: () => void) {}

  public load(names: Record<string, DeviceName> = {}, profiles: Record<string, MobileProfile> = {}) {
    this.names = names;
    this.profiles = profiles;
    this.indexGroups();
  }

  private indexGroups() {
    this.groupNames.clear();
    for (const record of Object.values(this.names)) {
      if (!record.groupId) continue;
      const current = this.groupNames.get(record.groupId);
      if (!current || newer(record, current)) this.groupNames.set(record.groupId, record);
    }
  }

  public display(device: Device): DirectoryDevice {
    const alias = this.names[device.peerId];
    const profile = this.profiles[device.peerId];
    const groupId = device.trusted ? alias?.groupId : undefined;
    const groupName = groupId && this.groupNames.get(groupId)?.name;
    return {
      ...device,
      displayName: groupName || alias?.name || device.displayName,
      app: profile?.app ?? device.displayName,
      groupId,
    };
  }

  public hasProfile(peerId: string) {
    return !!this.profiles[peerId];
  }

  public async remember(device: Device, profile: MobileProfile) {
    if (typeof profile?.app !== 'string' || (profile.fingerprint !== null && !/^[a-f0-9]{64}$/.test(profile.fingerprint))) return;
    const { peerId } = device;
    const previous = this.profiles[peerId];
    if (previous?.app === profile.app && previous.fingerprint === profile.fingerprint) return;
    const alias = this.names[peerId];
    if (profile.fingerprint && !alias?.groupId) {
      // The scoped digest never leaves this directory. Peers share an opaque group ID.
      const matches = Object.keys(this.profiles).filter(id => this.profiles[id].fingerprint === profile.fingerprint);
      const groups = new Set(matches.map(id => this.names[id]?.groupId).filter(Boolean));
      const groupId = groups.size === 1 ? [...groups][0]! : randomUUID();
      const existing = this.groupNames.get(groupId);
      this.names[peerId] = {
        groupId,
        name: existing?.name ?? alias?.name ?? device.displayName,
        updatedAt: existing?.updatedAt ?? alias?.updatedAt ?? 0,
      };
      this.indexGroups();
    }
    this.profiles[peerId] = { app: profile.app, fingerprint: profile.fingerprint ?? previous?.fingerprint ?? null };
    await this.store.update(settings => {
      settings.mobileProfiles = { ...this.profiles };
      settings.deviceNames = { ...this.names };
    }, true);
    this.notify();
  }

  public async group(device: Device, target: Device | undefined, devices: Device[]) {
    // A manual grouping is portable; the per-observer OS digest stays local.
    const targetGroup = target && this.display(target).groupId;
    const members = target ? devices.filter(d => d.peerId === target.peerId || (targetGroup && this.display(d).groupId === targetGroup)) : [];
    const groupId = (target && this.names[target.peerId]?.groupId) ?? randomUUID();
    const name = this.display(target ?? device).displayName;
    const records = [device, ...members].map(d => {
      const updatedAt = Math.max(Date.now(), (this.names[d.peerId]?.updatedAt ?? 0) + 1);
      return [d.peerId, { name, updatedAt, groupId }] as const;
    });
    await this.merge(Object.fromEntries(records), records.map(([id]) => id));
  }

  public select(ids: string[]) {
    return Object.fromEntries(ids.filter(id => Object.hasOwn(this.names, id)).map(id => [id, this.names[id]]));
  }

  public async rename(peerId: string, name: string) {
    const groupId = this.names[peerId]?.groupId;
    const ids = groupId ? Object.keys(this.names).filter(id => this.names[id].groupId === groupId) : [peerId];
    const updatedAt = Math.max(Date.now(), ...ids.map(id => (this.names[id]?.updatedAt ?? 0) + 1));
    await this.merge(Object.fromEntries(ids.map(id => [id, { ...this.names[id], name: name.trim(), updatedAt }])), ids);
  }

  public async merge(incoming: Record<string, DeviceName>, ids: string[]) {
    const changes = ids.filter(id => {
      const next = incoming[id];
      const current = this.names[id];
      return typeof next?.name === 'string' && next.name.trim() && Number.isSafeInteger(next.updatedAt) &&
        (next.groupId === undefined || typeof next.groupId === 'string') && (!current || newer(next, current));
    });
    if (!changes.length) return;
    for (const id of changes) this.names[id] = incoming[id];
    this.indexGroups();
    await this.store.update(settings => {
      settings.deviceNames = { ...this.names };
    }, true);
    this.notify();
  }
}

function newer(next: DeviceName, current: DeviceName) {
  if (next.updatedAt !== current.updatedAt) return next.updatedAt > current.updatedAt;
  if (next.name !== current.name) return next.name > current.name;
  return (next.groupId ?? '') > (current.groupId ?? '');
}
