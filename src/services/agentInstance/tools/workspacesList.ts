/**
 * Workspaces List Tool
 * Discover wiki workspaces on demand in scripts, or insert them at a native template's chosen position.
 */
import { container } from '@services/container';
import { logger } from '@services/libs/log';
import serviceIdentifier from '@services/serviceIdentifier';
import type { IWorkspaceService } from '@services/workspaces/interface';
import { isWikiWorkspace } from '@services/workspaces/interface';
import { identity } from 'lodash';
import { z } from 'zod/v4';
import { defineDesktopTool } from './defineToolDefinition';
import { createNativeModelToolDefinitions } from './nativeModelTools';

const t = identity;

/**
 * Workspaces List Parameter Schema
 */
export const WorkspacesListParameterSchema = z.object({
  targetId: z.string().meta({
    title: t('Schema.WorkspacesList.TargetIdTitle'),
    description: t('Schema.WorkspacesList.TargetId'),
  }),
  position: z.enum(['before', 'after']).meta({
    title: t('Schema.WorkspacesList.PositionTitle'),
    description: t('Schema.WorkspacesList.Position'),
  }),
}).meta({
  title: t('Schema.WorkspacesList.Title'),
  description: t('Schema.WorkspacesList.Description'),
});

export type WorkspacesListParameter = z.infer<typeof WorkspacesListParameterSchema>;

export function getWorkspacesListParameterSchema() {
  return WorkspacesListParameterSchema;
}

const tools = {
  workspacesList: z.strictObject({}).meta({
    title: 'workspacesList',
    description: 'List available wiki workspaces as an array of { id, name }. Use the name as workspaceName in wiki tools.',
  }),
};

async function listWikiWorkspaces() {
  const workspaceService = container.get<IWorkspaceService>(serviceIdentifier.Workspace);
  // The workspace cache may still be empty during startup.
  const workspaces = await workspaceService.getWorkspacesAsList() ?? [];
  return workspaces.filter(isWikiWorkspace).map(({ id, name }) => ({ id, name }));
}

export const workspacesListDefinition = defineDesktopTool({
  toolId: 'workspacesList',
  displayName: t('Schema.WorkspacesList.Title'),
  description: t('Schema.WorkspacesList.Description'),
  configSchema: WorkspacesListParameterSchema,
  llmToolSchemas: tools,

  async onProcessPrompts({ config, toolConfig, agentFrameworkContext, registerModelTool, findPrompt, injectContent }) {
    if (agentFrameworkContext.workflowCapabilities?.toolDisclosure === 'script') {
      for (const tool of createNativeModelToolDefinitions(tools)) registerModelTool(tool);
      return;
    }
    const target = findPrompt(config.targetId);
    if (!target || target.prompt.enabled === false) return;

    const wikiWorkspaces = await listWikiWorkspaces();

    if (wikiWorkspaces.length === 0) {
      logger.debug('No wiki workspaces found to inject', { toolId: toolConfig.id });
      return;
    }

    const workspacesList = wikiWorkspaces
      .map((workspace) => `- ${workspace.name} (ID: ${workspace.id})`)
      .join('\n');
    injectContent({
      id: `workspaces-list-${toolConfig.id}`,
      caption: 'Available Workspaces',
      targetId: config.targetId,
      position: config.position,
      content: `\n\nAvailable Wiki Workspaces:\n${workspacesList}\n\n`,
    });

    logger.debug('Workspaces list injected successfully', {
      targetId: config.targetId,
      position: config.position,
      toolId: toolConfig.id,
      workspaceCount: wikiWorkspaces.length,
    });
  },

  async onResponseComplete({ toolCall, executeToolCall }) {
    if (!toolCall?.found || toolCall.toolId !== 'workspacesList') return;
    await executeToolCall('workspacesList', async () => ({ success: true, data: JSON.stringify(await listWikiWorkspaces()) }));
  },
});
