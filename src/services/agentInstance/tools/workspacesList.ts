import { t } from '@services/libs/i18n/placeholder';
import { z } from 'zod/v4';
import { defineWikiGroup } from './wikiToolAdapter';
import { listWikiWorkspaces } from './wikiWorkspace';

export const workspacesListDefinition = defineWikiGroup({
  toolId: 'workspacesList',
  displayName: t('Schema.WorkspacesList.Title'),
  description: t('Schema.WorkspacesList.Description'),
  configSchema: z.object({}),
}, {
  async 'wiki-list-workspaces'() {
    return { workspaces: (await listWikiWorkspaces()).map(({ id, name }) => ({ workspaceId: id, title: name || id })) };
  },
});
