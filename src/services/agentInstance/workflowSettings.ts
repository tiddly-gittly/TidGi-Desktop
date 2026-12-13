import type { IWikiWorkspace, IWorkspace } from '@services/workspaces/interface';
import { type LoopProfile, type LoopScriptCapabilities, resolveWorkflowSettings, type WorkflowSettings } from 'memeloop';

export interface DesktopWorkflow extends LoopScriptCapabilities {
  workflowId: string;
  name: string;
  agents: string[];
  knowledgeAvailable: boolean;
}

export interface DesktopConversationWorkflow extends LoopScriptCapabilities {
  workflowId?: string;
  defaultSendMode?: string;
}

export const defaultWorkflowId = 'builtin:agent-tool-loop/default';

export function writableKnowledgeWorkspace(workspace: IWorkspace | undefined): workspace is IWikiWorkspace {
  return !!workspace && 'wikiFolderLocation' in workspace && !workspace.readOnlyMode && !workspace.hibernated && !workspace.isSubWiki;
}

export function hasKnowledgeTools(profile: Pick<LoopProfile, 'agentTools' | 'agentFrameworkConfig'>): boolean {
  return ['wikiSearch', 'wikiOperation'].every(toolId => {
    const plugin = profile.agentFrameworkConfig?.plugins.find(item => item.toolId === toolId);
    const approval = plugin?.approval;
    // A background handoff cannot satisfy a tool's interactive approval policy.
    if (approval && (typeof approval !== 'object' || !('mode' in approval) || approval.mode !== 'auto')) return false;
    const tool = plugin ?? profile.agentTools?.find(item => item.toolId === toolId);
    return tool !== undefined && tool.enabled !== false;
  });
}

/** Match profiles that resolve to the same script without persisting inline source. */
export function desktopWorkflowId(profile: Pick<LoopProfile, 'id' | 'loopId' | 'scriptReference'>): string {
  const reference = profile.scriptReference;
  if (!reference) return `legacy:${profile.loopId ?? 'agent-tool-loop'}`;
  if (reference.kind === 'source') return `profile:${profile.id}`;
  if (reference.kind === 'specifier') return `specifier:${reference.specifier}`;
  return reference.id;
}

export function defaultWorkflowSendMode(capabilities: LoopScriptCapabilities, values?: WorkflowSettings): string | undefined {
  const mode = resolveWorkflowSettings(capabilities, values).defaultSendMode;
  return capabilities.sendModes?.length && typeof mode === 'string' ? mode : undefined;
}
