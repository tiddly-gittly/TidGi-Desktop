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
export const wikiWorkflowModulePrefix = 'tidgi-approved-wiki-';
const wikiBindingName = /^([0-9a-f]{64})-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.mjs$/u;

// Reserved for runtime projections only. Core copies the module name but
// discards extra reference fields. This is a settings key, never an approval.
export const inlineWorkflowModulePrefix = 'tidgi-bound-profile:';

export function writableKnowledgeWorkspace(workspace: IWorkspace | undefined): workspace is IWikiWorkspace {
  return !!workspace && 'wikiFolderLocation' in workspace && !workspace.readOnlyMode && !workspace.hibernated && !workspace.isSubWiki;
}

export function hasKnowledgeTools(profile: Pick<LoopProfile, 'agentTools' | 'agentFrameworkConfig'>): boolean {
  return ['wikiSearch', 'wikiOperation'].every(toolId => {
    if (profile.agentFrameworkConfig?.disabledTools?.includes(toolId)) return false;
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
  if (!reference) return !profile.loopId || profile.loopId === 'agent-tool-loop' ? defaultWorkflowId : `legacy:${profile.loopId}`;
  if (reference.kind === 'source') {
    // Only the declaration identity is shared. The suffix identifies one local approval, not its settings.
    if (reference.name?.startsWith(wikiWorkflowModulePrefix)) {
      const hash = wikiBindingName.exec(reference.name.slice(wikiWorkflowModulePrefix.length))?.[1];
      if (hash) return `wiki:${hash}`;
    }
    if (reference.name?.startsWith(inlineWorkflowModulePrefix)) {
      return `profile:${reference.name.slice(inlineWorkflowModulePrefix.length)}`;
    }
    return `profile:${profile.id}`;
  }
  if (reference.kind === 'specifier') return `specifier:${reference.specifier}`;
  return reference.id;
}

export function defaultWorkflowSendMode(capabilities: LoopScriptCapabilities, values?: WorkflowSettings, overrides?: WorkflowSettings): string | undefined {
  const mode = resolveWorkflowSettings(capabilities, values, overrides).defaultSendMode;
  return capabilities.sendModes?.length && typeof mode === 'string' ? mode : undefined;
}
