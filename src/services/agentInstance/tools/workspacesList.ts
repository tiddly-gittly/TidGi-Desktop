/**
 * Workspaces List Tool
 * Injects available wiki workspaces list into prompts
 */
import { container } from '@services/container';
import { logger } from '@services/libs/log';
import serviceIdentifier from '@services/serviceIdentifier';
import type { IWorkspaceService } from '@services/workspaces/interface';
import { isWikiWorkspace } from '@services/workspaces/interface';
import { identity } from 'lodash';
import { z } from 'zod/v4';
import { defineDesktopTool } from './defineToolDefinition';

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

/**
 * Workspaces List Tool Definition
 */
export const workspacesListDefinition = defineDesktopTool({
  toolId: 'workspacesList',
  displayName: t('Schema.WorkspacesList.Title'),
  description: t('Schema.WorkspacesList.Description'),
  configSchema: WorkspacesListParameterSchema,

  async onProcessPrompts({ config, toolConfig, findPrompt, injectContent }) {
    const target = findPrompt(config.targetId);
    if (!target || target.prompt.enabled === false) return;

    // Get available wikis
    const workspaceService = container.get<IWorkspaceService>(serviceIdentifier.Workspace);
    // Startup and tests can briefly observe the service before its workspace
    // cache is populated. Treat that as an empty list instead of aborting every
    // prompt-processing hook for the Agent.
    const workspaces = await workspaceService.getWorkspacesAsList() ?? [];
    const wikiWorkspaces = workspaces.filter(isWikiWorkspace);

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
});
