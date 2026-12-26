import { container } from '@services/container';
import { t } from '@services/libs/i18n/placeholder';
import serviceIdentifier from '@services/serviceIdentifier';
import type { IWorkspaceService } from '@services/workspaces/interface';
import { isWikiWorkspace } from '@services/workspaces/interface';
import { z } from 'zod/v4';
import { defineDesktopTool } from './defineToolDefinition';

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
  configSchema: z.object({}),
  llmToolSchemas: {
    workspacesList: z.strictObject({}).meta({
      title: 'workspacesList',
      description: t('Schema.WorkspacesList.Description'),
    }),
  },

  async onResponseComplete({ toolCall, executeToolCall }) {
    if (!toolCall?.found || toolCall.toolId !== 'workspacesList') return;
    await executeToolCall('workspacesList', async () => ({ success: true, data: JSON.stringify(await listWikiWorkspaces()) }));
  },
});
