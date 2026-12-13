import { Bonjour } from 'bonjour-service';
import { type NetworkInterfaceInfo, networkInterfaces } from 'node:os';

function privateIPv4(address: string): boolean {
  const parts = address.split('.').map(Number);
  if (parts.length !== 4 || parts.some(part => !Number.isInteger(part) || part < 0 || part > 255)) return false;
  const [a, b] = parts;
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254);
}

export function lanDiscoveryInterfaces(interfaces: NodeJS.Dict<NetworkInterfaceInfo[]> = networkInterfaces()): string[] {
  // A real Windows LAN can itself be a Hyper-V vEthernet adapter. Select by
  // address, not adapter name; each advertisement stays on its own interface.
  return [
    ...new Set(
      Object.values(interfaces).flatMap(entries =>
        (entries ?? [])
          .filter(entry => entry.family === 'IPv4' && !entry.internal && privateIPv4(entry.address))
          .map(entry => entry.address)
      ),
    ),
  ].sort();
}

/** Android <14 resolves only one A record. Give each interface its own host/service. */
export function publishLanDevice(peerId: string, webSocketPort: number, onError: (error: unknown) => void, displayName = 'TidGi Desktop'): () => void {
  const publishers = new Map<string, Bonjour>();
  const stopPublisher = (bonjour: Bonjour) => {
    bonjour.unpublishAll(() => {
      bonjour.destroy();
    });
  };
  const refresh = () => {
    const addresses = lanDiscoveryInterfaces();
    for (const [address, publisher] of publishers) {
      if (addresses.includes(address)) continue;
      publishers.delete(address);
      stopPublisher(publisher);
    }
    for (const address of addresses) {
      if (publishers.has(address)) continue;
      // bonjour-service forwards constructor options to multicast-dns. Bind
      // wildcard to receive multicast; explicitly choose the outgoing NIC.
      const multicastOptions = { interface: address, bind: '0.0.0.0', port: 5353 };
      const bonjour = new Bonjour(multicastOptions, onError);
      publishers.set(address, bonjour);
      const instance = 'TidGi-' + peerId.slice(-16) + '-' + address.replaceAll('.', '-');
      const service = bonjour.publish({
        name: instance,
        host: instance.toLowerCase() + '.local',
        type: 'memeloop',
        protocol: 'tcp',
        port: webSocketPort,
        disableIPv6: true,
        probe: true,
        txt: { v: '1', peer: peerId, transport: 'ws', name: Array.from(displayName).slice(0, 60).join('') },
      });
      // Bonjour otherwise inserts every NIC's A record, including unreachable
      // WSL/Hyper-V addresses. Restrict its public record generator before the
      // asynchronous uniqueness probe completes and registers the records.
      const records = service.records.bind(service);
      service.records = () => records().filter(record => record.type !== 'A' || record.data === address);
      service.on('error', onError);
    }
  };
  refresh();
  const timer = setInterval(() => {
    try {
      refresh();
    } catch (error) {
      onError(error);
    }
  }, 30_000);
  timer.unref();
  return () => {
    clearInterval(timer);
    for (const bonjour of publishers.values()) stopPublisher(bonjour);
    publishers.clear();
  };
}
