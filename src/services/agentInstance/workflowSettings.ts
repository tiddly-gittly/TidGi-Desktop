import type { IWikiWorkspace, IWorkspace, IWorkspaceService } from '@services/workspaces/interface';
import { WorkspaceType } from '@services/workspaces/workspaceType';
import { type AgentDefinition, effectiveToolPolicy, type LoopScriptCapabilities, resolveWorkflowSettings, type WorkflowSettings } from 'memeloop';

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

function validWorkspaceId(id: unknown): id is string {
  return typeof id === 'string' && id.length > 0 && id === id.trim();
}

export function writableKnowledgeWorkspace(workspace: IWorkspace | undefined): workspace is IWikiWorkspace {
  return !!workspace && validWorkspaceId(workspace.id) && 'wikiFolderLocation' in workspace &&
    typeof workspace.wikiFolderLocation === 'string' && !!workspace.wikiFolderLocation.trim() &&
    (workspace.workspaceType === undefined || workspace.workspaceType === WorkspaceType.folder) &&
    !workspace.readOnlyMode && !workspace.hibernated && !workspace.isSubWiki;
}

export function hasKnowledgeTools({ toolPolicy }: Pick<AgentDefinition, 'toolPolicy'>): boolean {
  // This module also runs in Preferences. Use the browser-safe policy resolver for legacy exclusions.
  const disabled = new Set(effectiveToolPolicy(toolPolicy)?.disabledTools);
  return [['wikiSearch', 'tiddler-read', 'tiddler-search'], ['wikiOperation', 'tiddler-put']].every(([toolId, ...calls]) => {
    if (disabled.has(toolId) || calls.some(call => disabled.has(call)) || (toolPolicy?.allowedTools && !toolPolicy.allowedTools.includes(toolId))) return false;
    const approval = toolPolicy?.options?.[toolId]?.approval;
    // Do not request an unattended handoff when a required tool needs confirmation.
    return approval === undefined || (!!approval && typeof approval === 'object' && 'mode' in approval && approval.mode === 'auto');
  });
}

/** Only an explicit local selection can supply a target for the normal Wiki tools. */
export async function desktopWorkflowSettings(
  profile: AgentDefinition,
  preferences: Record<string, WorkflowSettings>,
  workspaces: Pick<IWorkspaceService, 'get'>,
): Promise<WorkflowSettings> {
  const { knowledgeWorkspaceId, noteHandoff, ...values } = preferences[desktopWorkflowId(profile)] ?? {};
  if (noteHandoff === true && profile.contributions?.settings?.noteHandoff !== false && validWorkspaceId(knowledgeWorkspaceId) && hasKnowledgeTools(profile)) {
    const workspace = await workspaces.get(knowledgeWorkspaceId).catch(() => undefined);
    if (writableKnowledgeWorkspace(workspace) && workspace.id === knowledgeWorkspaceId) {
      return { ...values, noteHandoff: true, knowledgeWorkspaceId };
    }
  }
  return { ...values, noteHandoff: false };
}

/** Match profiles that resolve to the same script without persisting inline source. */
export function desktopWorkflowId(profile: Pick<AgentDefinition, 'id' | 'workflow'>): string {
  const reference = profile.workflow;
  if (!reference) return defaultWorkflowId;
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
