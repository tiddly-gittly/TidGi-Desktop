import type { DirectoryDevice } from '@services/deviceNetwork/interface';

const priority = { online: 0, connecting: 1, nearby: 2, offline: 3 };

export function deviceGroups(devices: DirectoryDevice[]) {
  const groups = new Map<string, DirectoryDevice[]>();
  for (const device of devices) {
    const id = device.groupId ?? device.peerId;
    const group = groups.get(id);
    if (group) group.push(device);
    else groups.set(id, [device]);
  }
  const compare = (a: DirectoryDevice, b: DirectoryDevice) => priority[a.reachability.state] - priority[b.reachability.state] || (b.lastSeen ?? 0) - (a.lastSeen ?? 0);
  return [...groups].map(([id, connections]) => ({ id, connections: connections.sort(compare) }))
    .sort((a, b) => compare(a.connections[0], b.connections[0]));
}

export function connectionLabel(device: DirectoryDevice) {
  return `${device.app ?? device.displayName} · ${device.peerId.slice(-6)}`;
}
