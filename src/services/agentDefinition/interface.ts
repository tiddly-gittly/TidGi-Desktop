/**
 * AgentDefinition service IPC interface.
 * memeloop core manages the model, Desktop provides the storage layer.
 */
import { AgentChannel } from '@/constants/channels';
import { ProxyPropertyType } from 'electron-ipc-cat/common';
import type { AgentDefinition, AgentLoopScriptPolicy, TiddlerFieldsForAgent } from 'memeloop';
import type { Observable } from 'rxjs';

export interface AgentTemplateTiddlerSource {
  tiddler: unknown;
  workspaceName: string;
}

export type AgentTemplateSource = () => Promise<AgentTemplateTiddlerSource[]>;

export interface AgentLoopScriptInput {
  id: string;
  source: string;
  metadata?: Record<string, unknown>;
  /** Compatibility with callers that still specify the host for an inline script. */
  loopId?: string;
}

export interface WikiWorkflowInfo {
  workspaceId: string;
  workspaceName: string;
  plugin?: string;
  override?: boolean;
  title: string;
  entry: string;
  metadataTitle?: string;
  loopId: 'agent-tool-loop' | 'agent-agent-loop';
  digest: string;
  version?: string;
  description?: string;
  permissions?: string;
  approved: boolean;
}

export interface WikiWorkflowSelection {
  conversationId: string;
  expectedDefinitionId: string;
  tabId: string | null;
  workspaceId: string;
  currentKey: string;
  targetKey: string;
}

export interface DefinitionWorkflowSelection extends WikiWorkflowSelection {
  /** The source of the script, not the new identity of the conversation. */
  targetDefinitionId: string;
  workspaceName?: string;
}

export interface WorkflowChoice {
  key: string;
  definitionId: string;
  assistant: string;
  scriptName?: string;
  builtinId?: string;
  unavailable?: boolean;
  current?: boolean;
  restoreBase?: boolean;
  wiki?: WikiWorkflowInfo;
}

export interface WorkflowScope {
  workspaceId?: string;
  workspaceName?: string;
}

export interface IAgentDefinitionService {
  workflowChanged$: Observable<string>;
  initialize(): Promise<void>;
  configureTemplateSource(source: AgentTemplateSource): void;
  createAgentDef(agent: AgentDefinition): Promise<AgentDefinition>;
  updateAgentDef(agent: Partial<AgentDefinition> & { id: string }): Promise<AgentDefinition>;
  saveAgentLoopScript(input: AgentLoopScriptInput): Promise<AgentDefinition>;
  getLoopScriptPolicy(purpose?: 'runtime' | 'preferences'): AgentLoopScriptPolicy;
  /** Main process only. These profiles may include approved inline source. */
  getWorkflowPreferenceProfiles(): Promise<Array<{ definition: AgentDefinition; wikiName?: string }>>;
  getAgentDefs(): Promise<AgentDefinition[]>;
  getWorkflowChoices(conversationId: string, expectedDefinitionId: string): Promise<WorkflowChoice[]>;
  selectWorkflow(request: DefinitionWorkflowSelection): Promise<void>;
  selectWikiWorkflow(request: WikiWorkflowSelection): Promise<boolean>;
  hasLocalWikiWorkflow(conversationId: string, expectedDefinitionId: string): Promise<boolean>;
  getAgentDef(id?: string, conversationId?: string): Promise<AgentDefinition | undefined>;
  getAgentTemplates(): Promise<AgentDefinition[]>;
  deleteAgentDef(id: string): Promise<void>;
}

export type { AgentDefinition, TiddlerFieldsForAgent };

export const AgentDefinitionServiceIPCDescriptor = {
  channel: AgentChannel.definition,
  properties: {
    workflowChanged$: ProxyPropertyType.Value$,
    createAgentDef: ProxyPropertyType.Function,
    updateAgentDef: ProxyPropertyType.Function,
    saveAgentLoopScript: ProxyPropertyType.Function,
    getAgentDefs: ProxyPropertyType.Function,
    getWorkflowChoices: ProxyPropertyType.Function,
    selectWorkflow: ProxyPropertyType.Function,
    selectWikiWorkflow: ProxyPropertyType.Function,
    hasLocalWikiWorkflow: ProxyPropertyType.Function,
    getAgentDef: ProxyPropertyType.Function,
    getAgentTemplates: ProxyPropertyType.Function,
    deleteAgentDef: ProxyPropertyType.Function,
  },
};
