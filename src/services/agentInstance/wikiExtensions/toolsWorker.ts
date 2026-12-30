import { WIKI_SAVE_TIMEOUT_MS } from '@/constants/wiki';
import { createWikiModules, parseWikiProviderDefinition, wikiToolSource } from '@memeloop/tiddlywiki';
import { waitForTiddlerDeletion, waitForTiddlerPersistence } from '@services/wiki/wikiWorker/tiddlerPersistence';
import { Ajv, type ValidateFunction } from 'ajv';
import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { ITiddlyWiki, Tiddler } from 'tiddlywiki';
import type { WikiHookDescriptor, WikiToolDescriptor } from './tools';

const tag = '$:/tags/AI/Tool';
const wikiText = 'text/vnd.tiddlywiki';

type Implementation =
  | { kind: 'action'; action: string; result?: string }
  | { kind: 'mjs'; script: string };

type Source = [title: string, shadow: string | null];

export type WikiToolMode = 'memory' | 'persistent' | 'readonly';

export interface BrowserWikiAction {
  fields: Record<string, string>;
  sources: Source[];
  action: string;
  result?: string;
  variables: Record<string, string>;
}

export type WikiToolResponse =
  | { location: 'wiki'; value: unknown }
  | { location: 'client'; kind: 'action'; payload: BrowserWikiAction }
  | { location: 'client'; kind: 'mjs'; script: string; input: Record<string, unknown> };

function parseParameters(text: string): WikiToolDescriptor['parameters'] | undefined {
  const schema: unknown = JSON.parse(text);
  if (!schema || typeof schema !== 'object' || Array.isArray(schema) || !('type' in schema) || schema.type !== 'object' || '$async' in schema) return;
  return schema as WikiToolDescriptor['parameters'];
}

function origin(wiki: ITiddlyWiki['wiki'], entry: Tiddler): Source {
  const key = entry.fields.title;
  return [key, wiki.tiddlerExists(key) ? null : wiki.getShadowSource(key) ?? null];
}

/** Desktop action templates and client scripts have their own execution and persistence paths. */
function resolveDesktopTool({ wiki }: ITiddlyWiki, workspaceId: string, title: string) {
  const declaration = wiki.getTiddler(title);
  if (!declaration?.hasTag(tag) || declaration.isDraft() || declaration.fields['module-type'] === 'ai-tool') return;
  const field = (key: string) => declaration.getFieldString(key, '').trim();
  const kind = field('kind');
  if (kind !== 'action' && kind !== 'mjs') return;
  const name = field('name');
  const description = field('description');
  if (!/^[a-zA-Z0-9_-]{1,64}$/.test(name) || !description) return;
  const parameters = parseParameters(field('parameters'));
  if (!parameters) return;

  const location = kind === 'mjs' || (kind === 'action' && field('location') === 'client') ? 'client' : 'wiki';
  if (field('location') && field('location') !== location) return;
  const sources = [origin(wiki, declaration)];
  let implementation: Implementation;
  if (kind === 'action') {
    const action = wiki.getTiddler(field('action'));
    const result = field('result') ? wiki.getTiddler(field('result')) : undefined;
    if (!action?.fields.text || (field('result') && !result)) return;
    for (const template of [action, result]) {
      if (!template) continue;
      if (template.isDraft() || (template.fields.type && template.fields.type !== wikiText)) return;
      sources.push(origin(wiki, template));
    }
    implementation = { kind, action: action.fields.text, result: result?.fields.text };
  } else if (declaration.fields.text?.trim()) {
    implementation = { kind, script: declaration.fields.text };
  } else {
    return;
  }
  const revision = createHash('sha256').update(JSON.stringify([
    workspaceId,
    sources,
    name,
    description,
    parameters,
    // Keep existing approvals stable, but never reuse a server action grant in a view.
    kind === 'action' && location === 'client' ? { ...implementation, location } : implementation,
    null, // Preserve the desktop revision format used by existing approvals.
  ])).digest('hex');
  const descriptor: WikiToolDescriptor = { name, description, parameters, revision, location, title, source: wikiToolSource(wiki, title, kind) };
  return { descriptor, implementation, sources, field };
}

// TW queues changes synchronously and delivers a batched event next tick.
// Snapshot only pending titles, so an unrelated queued edit cannot block this action.
export async function persistAction<T>($tw: ITiddlyWiki, invoke: () => T): Promise<T> {
  const wiki = $tw.wiki as typeof $tw.wiki & { changedTiddlers?: Record<string, unknown> };
  const pending = () => Object.keys(wiki.changedTiddlers ?? {});
  const before = new Map(pending().map(title => [title, wiki.getChangeCount(title)]));
  const result = invoke();
  const deadline = Date.now() + WIKI_SAVE_TIMEOUT_MS;
  await Promise.all(
    pending().map(async title => {
      const revision = wiki.getChangeCount(title);
      if (revision === before.get(title)) return;
      if (!wiki.tiddlerExists(title)) return waitForTiddlerDeletion($tw, title, revision, deadline);
      const saved = await waitForTiddlerPersistence($tw, title, revision, deadline);
      if (saved === 'excluded' && !/^\$:\/(?:temp|state|status)\//.test(title)) throw new Error('note_excluded_from_sync');
    }),
  );
  return result;
}

/** One host per booted TW instance. The workspace identity is supplied by the worker, never by a tiddler. */
export class WikiToolHost {
  private readonly calls = new Map<string, AbortController>();
  private readonly validators = new Map<string, { revision: string; validate: ValidateFunction }>();
  private readonly modules: ReturnType<typeof createWikiModules>;

  constructor(private readonly $tw: ITiddlyWiki, private readonly workspaceId: string, private readonly mode: WikiToolMode = $tw.syncer ? 'persistent' : 'memory') {
    this.modules = createWikiModules($tw, workspaceId);
  }

  // A registered module alone is insufficient: require both original shadows of the same installed plugin.
  private readonly bootId = randomUUID();

  providerPin(title: string, expectedSource?: string) {
    if (this.mode === 'readonly') return;
    const { wiki } = this.$tw;
    const entry = wiki.getTiddler(title);
    if (!entry || entry.isDraft() || !entry.fields.tags?.includes('$:/tags/AI/Provider') || wiki.tiddlerExists(title)) return;
    const moduleTitle = entry.fields['ai-entry'];
    const plugin = wiki.getShadowSource(title);
    if (
      typeof moduleTitle !== 'string' || !plugin?.startsWith('$:/plugins/') ||
      wiki.tiddlerExists(moduleTitle) || wiki.getShadowSource(moduleTitle) !== plugin
    ) return;
    const installed = wiki.getTiddler(plugin);
    if (!installed || installed.fields['plugin-type'] !== 'plugin' || installed.isDraft()) return;
    const source = entry.fields.text;
    if ((expectedSource !== undefined && expectedSource !== source) || typeof source !== 'string' || parseWikiProviderDefinition(this.workspaceId, source)?.plugin !== plugin) {
      return;
    }
    const revision = this.modules.providerRevision(moduleTitle);
    if (!revision) return;
    const digest = createHash('sha256').update(JSON.stringify([
      'desktop-ai-provider-v1',
      this.workspaceId,
      plugin,
      installed.fields.text,
      title,
      source,
      moduleTitle,
      revision,
    ])).digest('hex');
    return { bootId: this.bootId, title, moduleTitle, revision, providerId: 'wiki-local-' + digest };
  }

  transformProvider(callId: string, pin: NonNullable<ReturnType<WikiToolHost['providerPin']>>, input: unknown) {
    return this.runModule(callId, async signal => {
      const verify = () => {
        if (!isDeepStrictEqual(this.providerPin(pin.title), pin)) throw new Error('wiki_provider_changed');
      };
      verify();
      const result = await this.modules.transformProvider(pin.moduleTitle, pin.revision, input, signal);
      verify();
      return result;
    });
  }

  private resolve(title: string) {
    const resolved = resolveDesktopTool(this.$tw, this.workspaceId, title);
    if (!resolved) return;
    const { revision, parameters } = resolved.descriptor;
    let cached = this.validators.get(title);
    if (cached?.revision !== revision) {
      // Isolate schema IDs and refs between tools. Never coerce, default or remove arguments.
      const validate = new Ajv({ ownProperties: true, strictSchema: true, strictTypes: false }).compile(parameters);
      cached = { revision, validate };
      this.validators.set(title, cached);
    }
    return { ...resolved, validate: cached.validate };
  }

  list(): WikiToolDescriptor[] {
    if (this.mode === 'readonly') return [];
    const descriptors: WikiToolDescriptor[] = [];
    const modules = new Map(this.modules.listTools().map(tool => [tool.title, tool]));
    const titles = new Set(this.$tw.wiki.getTiddlersWithTag(tag));
    for (const title of this.validators.keys()) {
      if (!titles.has(title)) this.validators.delete(title);
    }
    for (const title of titles) {
      const module = modules.get(title);
      if (module) {
        descriptors.push({ ...module, location: 'wiki' });
        continue;
      }
      try {
        const tool = this.resolve(title);
        if (tool) descriptors.push(tool.descriptor);
      } catch {
        // An invalid declaration/schema must not disable unrelated plugins.
        this.validators.delete(title);
      }
    }
    return descriptors;
  }

  listHooks(): WikiHookDescriptor[] {
    return this.mode === 'readonly' ? [] : this.modules.listHooks();
  }

  cancel(callId: string): void {
    this.calls.get(callId)?.abort();
  }

  async executeHook(callId: string, descriptor: WikiHookDescriptor, input: unknown): Promise<unknown> {
    if (this.mode === 'readonly') throw new Error('rpc_permission_denied');
    return await this.runModule(callId, signal => this.modules.executeHook(descriptor, input, signal));
  }

  async execute(callId: string, descriptor: WikiToolDescriptor, input: Record<string, unknown>): Promise<WikiToolResponse> {
    if (this.mode === 'readonly') throw new Error('rpc_permission_denied');
    if ('language' in descriptor && typeof descriptor.language === 'string') {
      const { location, language, ...module } = descriptor;
      const { source } = module;
      if (location !== 'wiki' || !source) throw new Error('Wiki tool unavailable or changed; refresh the tool list');
      const value = await this.runModule(callId, signal => this.modules.executeTool({ ...module, language, source: { ...source, language } }, input, signal));
      return { location, value };
    }
    const tool = this.resolve(descriptor.title);
    if (!tool || !isDeepStrictEqual(descriptor, tool.descriptor)) throw new Error('Wiki tool unavailable or changed; refresh the tool list');
    const { implementation, validate } = tool;
    if (!validate(input)) throw new TypeError(`Invalid Wiki tool arguments: ${validate.errors?.[0]?.message}`);
    if (implementation.kind === 'mjs') return { location: 'client', kind: 'mjs', script: implementation.script, input };

    const { $tw, workspaceId } = this;
    if (this.mode === 'persistent' && !$tw.syncer) throw new Error('Wiki filesystem syncer is unavailable');
    const variables: Record<string, string> = { workspaceId, args: JSON.stringify(input), currentTiddler: descriptor.title };
    for (const [key, value] of Object.entries(input)) {
      variables[`arg-${key}`] = typeof value === 'string' ? value : JSON.stringify(value);
    }
    if (descriptor.location === 'client') {
      const keys = ['name', 'description', 'parameters', 'kind', 'location', 'action', 'result'];
      const fields = Object.fromEntries(keys.map(key => [key, tool.field(key)]));
      return {
        location: 'client',
        kind: 'action',
        payload: { fields, sources: tool.sources, variables, action: implementation.action, result: implementation.result },
      };
    }
    const invoke = () => {
      $tw.wiki.invokeActionString(implementation.action, null, variables, { parentWidget: $tw.rootWidget });
      return implementation.result === undefined ? null : $tw.wiki.renderText('text/plain', wikiText, implementation.result, { variables });
    };
    return { location: 'wiki', value: this.mode === 'persistent' ? await persistAction($tw, invoke) : invoke() };
  }

  private async runModule(callId: string, invoke: (signal: AbortSignal) => Promise<unknown>): Promise<unknown> {
    if (this.calls.has(callId)) throw new Error('Duplicate Wiki tool call');
    const controller = new AbortController();
    this.calls.set(callId, controller);
    try {
      return await invoke(controller.signal);
    } finally {
      this.calls.delete(callId);
    }
  }
}
