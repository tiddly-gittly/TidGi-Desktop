import type { AgentDefinitionEntity } from '@services/database/schema/agent';
import { ConversationWorkspaceChoiceEntity } from '@services/database/schema/conversationEditing';
import { isWikiWorkspace, type IWorkspaceService } from '@services/workspaces/interface';
import {
  BUILTIN_AGENT_AGENT_LOOP_QUALITY_GATE_SCRIPT_ID,
  BUILTIN_AGENT_TOOL_LOOP_DEFAULT_SCRIPT_ID,
  digestNormalizedScript,
  getBuiltinAgentAgentLoopSource,
  getBuiltinAgentToolLoopSource,
  normalizeScript,
} from 'memeloop';
import type { EntityManager } from 'typeorm';
import { getDefaultAgentDefinitionId, workflowHost } from './defaults';
import type { WorkflowChoice, WorkflowScope } from './interface';
import { isScopedWorkflow, matchesWorkflowScope } from './workflowScope';

/** Only the persisted conversation selection and the host's workspace directory establish scope. */
export async function readWorkflowScope(manager: EntityManager, conversationId: string, workspaces?: Pick<IWorkspaceService, 'get'>): Promise<WorkflowScope> {
  const saved = await manager.getRepository(ConversationWorkspaceChoiceEntity).findOneBy({ conversationId });
  if (!saved?.workspaceId) return {};
  if (!workspaces) throw new Error('Conversation workspace directory unavailable');
  const workspace = await workspaces.get(saved.workspaceId);
  if (!workspace || workspace.id !== saved.workspaceId || !isWikiWorkspace(workspace) || workspace.isSubWiki) return {};
  return { workspaceId: workspace.id, workspaceName: workspace.name };
}

/** Inspect only persisted bindings. Never load a module or query wiki templates to populate the composer. */
export async function workflowChoice(profile: AgentDefinitionEntity, scope: WorkflowScope): Promise<WorkflowChoice | undefined> {
  const { id } = profile;
  if (id.startsWith('temp-') || !profile.name) return;
  if (!matchesWorkflowScope(profile, scope)) return;
  const loop = workflowHost(profile);
  if (loop !== 'agent-tool-loop' && loop !== 'agent-agent-loop') return;
  const reference = profile.scriptReference ?? {
    kind: 'builtin',
    id: loop === 'agent-tool-loop' ? BUILTIN_AGENT_TOOL_LOOP_DEFAULT_SCRIPT_ID : BUILTIN_AGENT_AGENT_LOOP_QUALITY_GATE_SCRIPT_ID,
  };
  if (reference.kind === 'specifier') return;
  const source = reference.kind === 'source'
    ? reference.source
    : loop === 'agent-tool-loop'
    ? getBuiltinAgentToolLoopSource(reference.id)
    : getBuiltinAgentAgentLoopSource(reference.id);
  if (!source?.trim()) return;
  const digest = await digestNormalizedScript(normalizeScript(source));
  if (reference.kind === 'source' && profile.approvedScriptDigest !== digest) return;
  const scriptName = reference.kind === 'source' ? reference.name?.trim() : reference.id.split('/').at(-1);
  return {
    key: `${loop}:${digest}`,
    definitionId: id,
    assistant: profile.name,
    scriptName: scriptName === `${id}.mjs` ? undefined : scriptName,
    builtinId: reference.kind === 'builtin' ? reference.id : undefined,
  };
}

/** An invalid binding is never a target. Only allow leaving it for the global default. */
export async function workflowChoices(profiles: AgentDefinitionEntity[], currentDefinitionId: string, scope: WorkflowScope): Promise<WorkflowChoice[]> {
  const current = profiles.find(profile => profile.id === currentDefinitionId);
  if (!current) return [];
  if (!matchesWorkflowScope(current, scope)) {
    const target = profiles.find(profile => profile.id === getDefaultAgentDefinitionId() && !isScopedWorkflow(profile));
    const fallback = target && await workflowChoice(target, scope);
    return fallback ? [{ key: 'out-of-scope', definitionId: current.id, unavailable: true, assistant: '' }, fallback] : [];
  }
  const choices = new Map<string, WorkflowChoice>();
  for (const profile of profiles) {
    const choice = await workflowChoice(profile, scope);
    if (!choice) continue;
    const previous = choices.get(choice.key);
    // The active binding wins; otherwise prefer the bundled assistant over a prompt-only copy.
    if (!previous || profile.id === currentDefinitionId || (previous.definitionId !== currentDefinitionId && profile.id === getDefaultAgentDefinitionId())) {
      choices.set(choice.key, choice);
    }
  }
  const result = [...choices.values()];
  return result.length > 1 && result.some(choice => choice.definitionId === currentDefinitionId) ? result : [];
}
