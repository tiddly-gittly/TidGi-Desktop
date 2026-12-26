import { WikiChannel } from '@/constants/channels';
import { ToolDefinitionRegistry, ToolSchemaRegistry } from 'memeloop';
import type { IToolRegistry, PromptConcatTool, ToolExecutionResult, ToolInvocationContext, ToolOperationEffect, ToolPolicy } from 'memeloop';
import { alarmClockDefinition } from '../tools/alarmClock';
import { askQuestionDefinition } from '../tools/askQuestion';
import { backlinksDefinition } from '../tools/backlinks';
import { desktopBuiltinToolDefinitions } from '../tools/builtinToolDefinitions';
import { conversationTrashDefinition } from '../tools/conversationTrash';
import { editTiddlerDefinition } from '../tools/editTiddler';
import { getErrorsDefinition } from '../tools/getErrors';
import { gitToolDefinition } from '../tools/git';
import { listTiddlersDefinition } from '../tools/listTiddlers';
import { mcpDefinition } from '../tools/modelContextProtocol';
import { recentDefinition } from '../tools/recent';
import { runChildAgentDefinition } from '../tools/spawnAgent';
import { tocDefinition } from '../tools/toc';
import { updateConversationIdentityDefinition } from '../tools/updateConversationIdentity';
import { webFetchDefinition } from '../tools/webFetch';
import { wikiOperationDefinition } from '../tools/wikiOperation';
import { wikiSearchDefinition } from '../tools/wikiSearch';
import { workspacesListDefinition } from '../tools/workspacesList';
import { zxScriptDefinition } from '../tools/zxScript';

// Only these adapters are active by default. The other application tools require selection.
const defaultApplicationDefinitions = [
  alarmClockDefinition,
  askQuestionDefinition,
  conversationTrashDefinition,
  gitToolDefinition,
  webFetchDefinition,
  workspacesListDefinition,
  wikiSearchDefinition,
  wikiOperationDefinition,
  runChildAgentDefinition,
  updateConversationIdentityDefinition,
  getErrorsDefinition,
];
// Dynamic adapters have their own script-callability and approval checks.
const defaultDesktopToolIds = new Set([...defaultApplicationDefinitions, mcpDefinition, zxScriptDefinition].map(tool => tool.toolId));
// Audit definitions, not guessed aliases: the keys are the actual model-facing schemas.
const scriptApplicationDefinitions = [
  ...defaultApplicationDefinitions,
  editTiddlerDefinition,
  backlinksDefinition,
  tocDefinition,
  recentDefinition,
  listTiddlersDefinition,
];
const modelToolSchemas = new Map(desktopBuiltinToolDefinitions.flatMap(definition => Object.entries(definition.llmToolSchemas ?? {})));
const scriptApplicationTools = new Set(scriptApplicationDefinitions.flatMap(definition => Object.keys(definition.llmToolSchemas ?? {})));
const wikiOperationTools = new Set(Object.keys(wikiOperationDefinition.llmToolSchemas ?? {}));

/** Normalize persisted names before intersecting Persona and conversation grants.
 * No legacy alias is registered or accepted as an executable tool. */
export function normalizeDesktopToolPolicy(policy?: ToolPolicy | null): ToolPolicy {
  // SQLite materializes an absent policy as null. An explicit empty allowlist still denies every tool.
  if (!policy) return {};
  const canonical = (id: string) => id === 'spawnAgent' || id === 'spawn-agent' ? runChildAgentDefinition.toolId : id;
  const normalize = (ids: string[]) => [...new Set(ids.map(canonical))];
  const result = { ...policy };
  if (policy.allowedTools) result.allowedTools = normalize(policy.allowedTools).filter(id => id !== 'summary');
  if (policy.disabledTools) result.disabledTools = normalize(policy.disabledTools);
  if (policy.options) {
    const { spawnAgent, 'spawn-agent': legacyCall, summary: _summary, ...options } = policy.options;
    const previous = spawnAgent ?? legacyCall;
    if (previous) options.runChildAgent = { ...previous, ...options.runChildAgent };
    result.options = options;
  }
  return result;
}

/** Bind registered handlers for this execution only. Never store a copy of the registry in a Persona. */
export function bindDesktopTools(savedPolicy: ToolPolicy): ToolPolicy {
  const policy = normalizeDesktopToolPolicy(savedPolicy);
  const disabled = new Set(policy.disabledTools);
  const selected = new Set(policy.allowedTools ?? defaultDesktopToolIds);
  const options: NonNullable<ToolPolicy['options']> = {};
  for (const { toolId, onProcessPrompts, llmToolSchemas } of desktopBuiltinToolDefinitions) {
    if (!selected.has(toolId) || disabled.has(toolId)) continue;
    // Dynamic groups bind through options. Only the tools discovered by the hook are callable.
    if (onProcessPrompts && !Object.keys(llmToolSchemas ?? {}).length) selected.delete(toolId);
    const settings = policy.options?.[toolId];
    const binding: Record<string, unknown> = { ...settings };
    // Editing a persistent definition always needs an individual decision.
    if (toolId === 'editAgentDefinition') {
      const rules = binding.approval;
      binding.approval = { ...rules && typeof rules === 'object' ? rules : {}, mode: 'confirm', allowPatterns: [] };
    }
    options[toolId] = binding;
  }
  return { ...policy, allowedTools: [...selected].filter(id => !disabled.has(id)), options };
}

type ToolFunction = (arguments_: Record<string, unknown>) => Promise<ToolExecutionResult>;
interface RegisteredTool {
  implementation: unknown;
  parameterSchema?: unknown;
  effect: ToolOperationEffect;
  owner?: symbol;
  managedTerminal?: boolean;
}

function createLazyToolLoader(): Map<string, ToolFunction> {
  const map = new Map<string, ToolFunction>();

  const wikiSearchFunction: ToolFunction = async (arguments_: Record<string, unknown>) => {
    const { executeWikiSearch } = await import('../tools/wikiSearch');
    return executeWikiSearch(arguments_ as Parameters<typeof executeWikiSearch>[0]);
  };

  map.set('wikiSearch', wikiSearchFunction);

  const wikiOperationFunction: ToolFunction = async (arguments_: Record<string, unknown>) => {
    const { executeWikiOperation } = await import('../tools/wikiOperation');
    return executeWikiOperation(arguments_ as Parameters<typeof executeWikiOperation>[0]);
  };

  map.set('wikiOperation', wikiOperationFunction);

  return map;
}

const lazyToolFunction = createLazyToolLoader();

export class MemeLoopDesktopToolRegistry implements IToolRegistry {
  private readonly registryTools = new Map<string, RegisteredTool>();
  private readonly promptPlugins = new Map<string, PromptConcatTool>();
  private readonly schemaRegistry = new ToolSchemaRegistry();
  private readonly definitionRegistry = new ToolDefinitionRegistry(this.promptPlugins, this.schemaRegistry);
  private disposed = false;

  public constructor() {
    try {
      for (const definition of desktopBuiltinToolDefinitions) {
        this.definitionRegistry.registerOwnedToolDefinition(definition);
      }
    } catch (error) {
      this.dispose();
      throw error;
    }
  }

  public registerTool(
    id: string,
    implementation: unknown,
    parameterSchema?: unknown,
    effect: ToolOperationEffect = 'execute',
  ): void {
    this.assertActive();
    this.assertCallable(id, implementation);
    this.registryTools.set(id, { implementation, parameterSchema, effect });
  }

  /** Ownership-aware registration used by runtime-scoped Core plugins. */
  public registerOwnedTool(
    id: string,
    implementation: unknown,
    parameterSchema?: unknown,
    effect: ToolOperationEffect = 'execute',
  ): () => boolean {
    return this.registerOwned(id, { implementation, parameterSchema, effect });
  }

  /** Only the host terminal adapter opts in. Replacements get a fresh record with no grant. */
  public registerManagedTerminalTool(
    id: string,
    implementation: (parameters: Record<string, unknown>, invocation?: ToolInvocationContext) => unknown,
    parameterSchema?: unknown,
    effect: ToolOperationEffect = 'execute',
  ): () => boolean {
    if (!id.startsWith('terminal.')) throw new Error(`Not a managed terminal tool: ${id}`);
    return this.registerOwned(id, { implementation, parameterSchema, effect, managedTerminal: true });
  }

  private registerOwned(id: string, tool: RegisteredTool): () => boolean {
    this.assertActive();
    this.assertCallable(id, tool.implementation);
    if (this.registryTools.has(id)) throw new Error(`Desktop tool already registered: ${id}`);
    const owner = Symbol(id);
    this.registryTools.set(id, { ...tool, owner });
    return () => {
      const current = this.registryTools.get(id);
      if (current?.owner !== owner) return false;
      return this.registryTools.delete(id);
    };
  }

  public unregisterTool(id: string): boolean {
    this.assertActive();
    return this.registryTools.delete(id);
  }

  public hasTool(id: string): boolean {
    this.assertActive();
    return this.registryTools.has(id) || lazyToolFunction.has(id) || this.definitionRegistry.getToolDefinition(id) !== undefined || modelToolSchemas.has(id);
  }

  public canCallFromScript(id: string, parameters?: Record<string, unknown>): boolean {
    this.assertActive();
    // A dynamically registered implementation must not inherit a builtin's approval.
    const registered = this.registryTools.get(id);
    if (registered) return registered.managedTerminal === true;
    if (!scriptApplicationTools.has(id)) return false;
    if (parameters && wikiOperationTools.has(id)) {
      return [WikiChannel.addTiddler, WikiChannel.deleteTiddler, WikiChannel.setTiddlerText].some(operation => parameters.operation === operation);
    }
    return true;
  }

  public getToolCallNames(id: string): readonly string[] {
    this.assertActive();
    return Object.keys(this.definitionRegistry.getToolDefinition(id)?.llmToolSchemas ?? {});
  }

  public getTool(id: string): unknown {
    this.assertActive();
    const registered = this.registryTools.get(id);
    if (registered !== undefined) return registered.implementation;
    return lazyToolFunction.get(id);
  }

  public listTools(): string[] {
    this.assertActive();
    return [
      ...new Set([
        ...this.registryTools.keys(),
        ...lazyToolFunction.keys(),
        ...this.definitionRegistry.getAllToolDefinitions().keys(),
        ...desktopBuiltinToolDefinitions.flatMap(definition => Object.keys(definition.llmToolSchemas ?? {})),
      ]),
    ];
  }

  public getToolParameterSchema(id: string): unknown {
    this.assertActive();
    const registered = this.registryTools.get(id);
    return registered?.parameterSchema ?? modelToolSchemas.get(id) ?? this.schemaRegistry.getToolParameterSchema(id);
  }

  public getToolMetadata(id: string) {
    this.assertActive();
    return this.schemaRegistry.getToolMetadata(id);
  }

  public getToolEffect(id: string): ToolOperationEffect | undefined {
    this.assertActive();
    return this.registryTools.get(id)?.effect;
  }

  public getPromptPlugins(): Map<string, PromptConcatTool> {
    this.assertActive();
    return this.promptPlugins;
  }

  public getToolSchemaRegistry(): ToolSchemaRegistry {
    this.assertActive();
    return this.schemaRegistry;
  }

  public getToolDefinitionRegistry(): ToolDefinitionRegistry {
    this.assertActive();
    return this.definitionRegistry;
  }

  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.definitionRegistry.dispose();
    this.schemaRegistry.clear();
    this.promptPlugins.clear();
    this.registryTools.clear();
  }

  private assertActive(): void {
    if (this.disposed) throw new Error('desktop_tool_registry_disposed');
  }

  private assertCallable(id: string, implementation: unknown): void {
    if (typeof implementation !== 'function') throw new TypeError(`Desktop tool implementation must be callable: ${id}`);
  }
}
