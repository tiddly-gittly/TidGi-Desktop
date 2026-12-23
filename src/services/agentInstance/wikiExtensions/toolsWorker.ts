import { WIKI_SAVE_TIMEOUT_MS } from '@/constants/wiki';
import { waitForTiddlerDeletion, waitForTiddlerPersistence } from '@services/wiki/wikiWorker/tiddlerPersistence';
import { Ajv, type ValidateFunction } from 'ajv';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { ITiddlyWiki, Tiddler } from 'tiddlywiki';
import type { WikiHookDescriptor, WikiToolDescriptor } from './tools';

const tag = '$:/tags/AI/Tool';
const moduleType = 'tidgi-ai-tool';
const hookTag = '$:/tags/AI/Hook';
const wikiText = 'text/vnd.tiddlywiki';

type Implementation =
  | { kind: 'action'; action: string; result?: string }
  | { kind: 'module'; module: string }
  | { kind: 'mjs'; script: string };

type ModuleHandler = (input: unknown, context: { $tw: ITiddlyWiki; workspaceId: string; signal: AbortSignal }) => unknown;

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

// TW's execute() also resolves relative paths, suffixes and Node packages.
// Only allow the exact JS definition registered by this wiki at boot.
function registeredModule({ wiki, modules }: ITiddlyWiki, key: string, type: string) {
  if (!key || key.startsWith('.') || !Object.hasOwn(modules.titles, key)) return;
  const entry = wiki.getTiddler(key);
  const registered = modules.titles[key];
  if (
    !entry || entry.isDraft() || entry.fields.type !== 'application/javascript' || entry.fields['module-type'] !== type ||
    registered.moduleType !== type || typeof registered.definition !== 'string' || registered.definition !== entry.fields.text
  ) return;
  return entry;
}

function resolveHook($tw: ITiddlyWiki, workspaceId: string, title: string) {
  const { wiki } = $tw;
  const declaration = wiki.getTiddler(title);
  if (!declaration?.hasTag(hookTag) || declaration.isDraft()) return;
  const point = declaration.getFieldString('ai-hook', '');
  // Match MemeLoop's versioned names. The selected workflow decides which points are active.
  if (!/^[^@\s]+@[1-9]\d*$/u.test(point)) return;
  const entry = registeredModule($tw, declaration.getFieldString('ai-entry', '').trim(), 'ai-hook');
  if (!entry) return;
  const revision = createHash('sha256').update(JSON.stringify([
    workspaceId,
    origin(wiki, declaration),
    point,
    origin(wiki, entry),
    entry.fields.text,
  ])).digest('hex');
  const descriptor: WikiHookDescriptor = { title, point, revision };
  return { descriptor, module: entry.fields.title };
}

/** Resolve through the live wiki, including shadows, without running any module during discovery. */
function resolveTool($tw: ITiddlyWiki, workspaceId: string, title: string) {
  const { wiki, modules } = $tw;
  const declaration = wiki.getTiddler(title);
  if (!declaration?.hasTag(tag) || declaration.isDraft()) return;
  const field = (key: string) => declaration.getFieldString(key, '').trim();
  const name = field('name');
  const description = field('description');
  if (!/^[a-zA-Z0-9_-]{1,64}$/.test(name) || !description) return;
  const parameters = parseParameters(field('parameters'));
  if (!parameters) return;

  const kind = field('kind');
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
  } else if (kind === 'module') {
    const key = field('module');
    const entry = registeredModule($tw, key, moduleType);
    if (!entry) return;
    sources.push(origin(wiki, entry));
    implementation = { kind, module: key };
  } else if (kind === 'mjs' && declaration.fields.text?.trim()) {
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
    implementation.kind === 'module' ? modules.titles[implementation.module].definition : null,
  ])).digest('hex');
  const descriptor: WikiToolDescriptor = { name, description, parameters, revision, location, title };
  return { descriptor, implementation, sources, field };
}

// TW queues changes synchronously and delivers a batched event next tick.
// Snapshot only pending titles, so an unrelated queued edit cannot block this action.
async function persistAction($tw: ITiddlyWiki, invoke: () => string | null) {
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

  constructor(private readonly $tw: ITiddlyWiki, private readonly workspaceId: string, private readonly mode: WikiToolMode = $tw.syncer ? 'persistent' : 'memory') {}

  private resolve(title: string) {
    const resolved = resolveTool(this.$tw, this.workspaceId, title);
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
    const titles = new Set(this.$tw.wiki.getTiddlersWithTag(tag));
    for (const title of this.validators.keys()) {
      if (!titles.has(title)) this.validators.delete(title);
    }
    for (const title of titles) {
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
    if (this.mode === 'readonly') return [];
    const descriptors: WikiHookDescriptor[] = [];
    for (const title of this.$tw.wiki.getTiddlersWithTag(hookTag)) {
      const hook = resolveHook(this.$tw, this.workspaceId, title);
      if (hook) descriptors.push(hook.descriptor);
    }
    return descriptors;
  }

  cancel(callId: string): void {
    this.calls.get(callId)?.abort();
  }

  async executeHook(callId: string, descriptor: WikiHookDescriptor, input: unknown): Promise<unknown> {
    if (this.mode === 'readonly') throw new Error('rpc_permission_denied');
    const hook = resolveHook(this.$tw, this.workspaceId, descriptor.title);
    if (!hook || !isDeepStrictEqual(descriptor, hook.descriptor)) throw new Error('Wiki hook unavailable or changed; refresh the hook list');
    return await this.runModule(callId, hook.module, input);
  }

  async execute(callId: string, descriptor: WikiToolDescriptor, input: Record<string, unknown>): Promise<WikiToolResponse> {
    if (this.mode === 'readonly') throw new Error('rpc_permission_denied');
    const tool = this.resolve(descriptor.title);
    if (!tool || !isDeepStrictEqual(descriptor, tool.descriptor)) throw new Error('Wiki tool unavailable or changed; refresh the tool list');
    const { implementation, validate } = tool;
    if (!validate(input)) throw new TypeError(`Invalid Wiki tool arguments: ${validate.errors?.[0]?.message}`);
    if (implementation.kind === 'mjs') return { location: 'client', kind: 'mjs', script: implementation.script, input };

    const { $tw, workspaceId } = this;
    if (implementation.kind === 'action') {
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

    return { location: 'wiki', value: await this.runModule(callId, implementation.module, input) };
  }

  private async runModule(callId: string, title: string, input: unknown): Promise<unknown> {
    if (this.calls.has(callId)) throw new Error('Duplicate Wiki tool call');
    const { $tw, workspaceId } = this;
    const { execute } = $tw.modules.execute(title, '');
    if (typeof execute !== 'function') throw new Error('Wiki module must export execute');
    const controller = new AbortController();
    this.calls.set(callId, controller);
    try {
      const value = await (execute as ModuleHandler)(input, { $tw, workspaceId, signal: controller.signal });
      controller.signal.throwIfAborted();
      return value;
    } finally {
      this.calls.delete(callId);
    }
  }
}
