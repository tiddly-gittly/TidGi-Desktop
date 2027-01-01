import { WIKI_RPC_SCHEME as scheme } from '@/constants/protocol';
import { serveWikiRequest, unpackWikiResponse, type WikiWebRequest, type WikiWebResponse, wikiWebRpc } from '@memeloop/tiddlywiki/node';
import type { IDeviceNetworkService } from '@services/deviceNetwork/interface';
import { randomUUID } from 'node:crypto';
import { resolveDefaultWiki } from '../tools/defaultWiki';
import { resolveWiki } from '../tools/wikiWorkspace';

export async function serveLocalWiki(input: WikiWebRequest): Promise<WikiWebResponse> {
  if (input.workspaceId === 'default') return serveWikiRequest((await resolveDefaultWiki(true)).instance, input);
  const writing = input.method === 'DELETE' || input.method === 'PUT';
  const { wiki, workerId, scope, workspace } = await resolveWiki(input.workspaceId, undefined, writing ? 'write' : 'read');
  if (!wiki || !workerId || scope) throw new Error('wiki_host_unavailable');
  const worker = wiki.getWorker(workerId);
  if (!worker) throw new Error('wiki_not_started');
  return worker.servePairedWiki(input, workspace.readOnlyMode);
}

export async function requestConversationWiki(network: IDeviceNetworkService, peerId: string | null, input: WikiWebRequest, signal?: AbortSignal) {
  if (peerId === null) return serveLocalWiki(input);
  return unpackWikiResponse(await network.sendRpc<WikiWebResponse>(peerId, wikiWebRpc.method, input, { signal }));
}

type WikiPage = { network: IDeviceNetworkService; peerId: string | null; workspaceId: string; initial?: WikiWebResponse };
const pages = new Map<string, WikiPage>();
const registered = new WeakSet<Electron.Session>();

/** One opaque, isolated origin per view. No localhost listener, cookies or SSH forwarding. */
export function registerWikiProtocol(session: Electron.Session) {
  if (registered.has(session)) return;
  session.protocol.handle(scheme, async request => {
    const url = new URL(request.url);
    const page = pages.get(url.hostname);
    if (!page) return new Response(null, { status: 410 });
    const method = request.method;
    if (method !== 'GET' && method !== 'PUT' && method !== 'DELETE') return new Response(null, { status: 405 });
    if (method !== 'GET' && request.headers.get('x-requested-with') !== 'TiddlyWiki') return new Response(null, { status: 403 });
    const initial = method === 'GET' && url.pathname === '/' && !url.search ? page.initial : undefined;
    if (initial) delete page.initial;
    const result = initial ?? await requestConversationWiki(page.network, page.peerId, {
      workspaceId: page.workspaceId,
      path: url.pathname + url.search,
      method,
      ...(method === 'PUT' && { body: await request.text() }),
    }, request.signal);
    const headers = new Headers(result.headers);
    headers.set('Cache-Control', 'no-store');
    return new Response(result.status === 204 || result.status === 304 ? null : result.body, { status: result.status, headers });
  });
  registered.add(session);
}

export async function openWikiPage(network: IDeviceNetworkService, conversationId: string, peerId: string | null, workspaceId: string) {
  if (!conversationId || !workspaceId || (peerId !== null && !network.getTrustedDevice(peerId))) throw new Error('wiki_host_unavailable');
  const { session } = await import('electron');
  registerWikiProtocol(session.defaultSession);
  // iframe load events also fire on network failures. Resolve the first GET
  // here so the caller can show a real error, then serve it exactly once.
  const initial = await requestConversationWiki(network, peerId, { workspaceId, method: 'GET', path: '/' });
  if (initial.status !== 200 || !initial.body) throw new Error('wiki_page_unavailable');
  const host = randomUUID();
  pages.set(host, { network, peerId, workspaceId, initial });
  return `${scheme}://${host}/`;
}

export function closeWikiPage(url: string) {
  pages.delete(new URL(url).hostname);
}
