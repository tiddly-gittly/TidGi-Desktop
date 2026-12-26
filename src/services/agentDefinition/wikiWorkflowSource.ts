import { WikiChannel } from '@/constants/channels';
import { extensionPages, isWikiExtensionTitle as validTitle } from '@services/wiki/extensionDeclarations';
import type { IWikiService } from '@services/wiki/interface';
import { digestNormalizedScript, normalizeScript, workflowHostId } from 'memeloop';
import { createHash } from 'node:crypto';
import type { WikiWorkflowInfo, WorkflowScope } from './interface';
import { wikiWorkflowProtocol } from './wikiWorkflowProtocol';

/** A local binding stores either Wiki consent or a reference to an independently approved definition. */
export type WikiOffering = WikiScriptOffering | DefinitionScriptBinding;

export interface DefinitionScriptBinding {
  profileId: string;
  key: string;
  label: string;
}

export interface WikiScriptOffering {
  protocol: typeof wikiWorkflowProtocol;
  key: string;
  identity: string;
  label: string;
  info: WikiWorkflowInfo;
  source: string;
  origins: string[];
}

type Fields = Record<string, unknown>;
type WikiReader = Pick<IWikiService, 'wikiOperationInServer'>;
const text = (value: unknown) => typeof value === 'string' ? value.trim() : '';
export const wikiDigest = (value: string) => createHash('sha256').update(value).digest('hex');

function parseMetadata(value: unknown): Fields {
  if (typeof value !== 'string' || value.length > 32_768) throw new Error('Invalid workflow metadata');
  const data: unknown = JSON.parse(value);
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('Invalid workflow metadata');
  return data as Fields;
}

async function* declarations(wiki: WikiReader, workspaceId: string, onlyTitle?: string): AsyncGenerator<Fields> {
  for await (const page of extensionPages(wiki, workspaceId, 'Workflow', { title: onlyTitle })) {
    for (const item of page) {
      if (item['ai-workflow'] === wikiWorkflowProtocol && validTitle(item.title) && item.title === item.title.trim()) yield item;
    }
  }
}

/** Resolve effective TW fields (including local overrides), never modules, rendered text or paths. */
export async function* scanWikiOfferings(wiki: WikiReader, scope: WorkflowScope, onlyTitle?: string): AsyncGenerator<WikiScriptOffering> {
  const { workspaceId, workspaceName } = scope;
  if (!workspaceId || !workspaceName) return;
  const fields = async (title: string): Promise<Fields> => {
    if (!validTitle(title)) throw new Error('Invalid workflow entry');
    const tiddler = await wiki.wikiOperationInServer(WikiChannel.getTiddler, workspaceId, [title]);
    if (tiddler?.fields?.title !== title || tiddler.fields['draft.of']) throw new Error('Missing workflow entry');
    return tiddler.fields;
  };
  const origin = async (title: string) => {
    if (!validTitle(title)) throw new Error('Invalid workflow title');
    const sources = await wiki.wikiOperationInServer(WikiChannel.runFilter, workspaceId, [
      `[[${title}]!is[tiddler]shadowsource[]addprefix[shadow:]] [[${title}]is[tiddler]shadowsource[]addprefix[override:]]`,
    ]);
    if (!sources.length) return 'local';
    if (sources.length !== 1 || !/^(shadow|override):.+$/u.test(sources[0])) throw new Error('Invalid workflow origin');
    return sources[0];
  };
  for await (const declaration of declarations(wiki, workspaceId, onlyTitle)) {
    try {
      const title = text(declaration.title);
      const manifest = declaration.type === 'application/json' ? parseMetadata(declaration.text) : {};
      const metadataTitle = text(declaration.metadata ?? manifest.metadata);
      const metadata = metadataTitle ? parseMetadata((await fields(metadataTitle)).text) : {};
      const details = { ...metadata, ...manifest, ...declaration };
      const entry = text(details.entry) || title;
      const script = entry === title ? declaration : await fields(entry);
      const source = script.text;
      if (typeof source !== 'string' || !source.trim() || Buffer.byteLength(source) > 512 * 1024 || script.type === 'application/json') continue;
      const titles = [...new Set([entry, title, metadataTitle].filter(Boolean))];
      const origins = await Promise.all(titles.map(origin));
      const label = text(details.caption) || text(details.name) || title;
      const info: WikiWorkflowInfo = {
        workspaceId,
        workspaceName,
        title,
        entry,
        metadataTitle: metadataTitle || undefined,
        plugin: origins[0] === 'local' ? undefined : origins[0].slice(origins[0].indexOf(':') + 1),
        override: origins[0].startsWith('override:'),
        description: text(details.description) || undefined,
        permissions: Array.isArray(details.permissions) ? details.permissions.map(text).join(', ') : text(details.permissions) || undefined,
        version: text(details.version) || undefined,
        digest: wikiDigest(source),
        approved: false,
      };
      // Core deduplicates normalized scripts. Consent additionally covers exact bytes and provenance.
      const host = workflowHostId({ workflow: { kind: 'source', source } });
      const identity = `${host}:${await digestNormalizedScript(normalizeScript(source))}`;
      const key = `wiki:${wikiDigest(JSON.stringify([wikiWorkflowProtocol, info, label, origins, metadata, manifest]))}`;
      yield { protocol: wikiWorkflowProtocol, key, identity, label, info, source, origins };
    } catch {
      // One broken declaration must not hide other workflows or prevent unbinding a missing entry.
    }
  }
}

export function readWikiOfferings(wiki: WikiReader, scope: WorkflowScope, onlyTitle?: string) {
  return Array.fromAsync(scanWikiOfferings(wiki, scope, onlyTitle));
}
