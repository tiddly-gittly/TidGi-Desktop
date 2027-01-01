import { t } from '@services/libs/i18n/placeholder';
import { z } from 'zod/v4';
import { defineWikiGroup } from './wikiToolAdapter';
import { listWikiWorkspaces } from './wikiWorkspace';

/** Metadata only, including for paired callers. Never expose local paths or wake a worker. */
export async function listWikis() {
  return { workspaces: (await listWikiWorkspaces()).map(({ id, name }) => ({ workspaceId: id, title: name || id })) };
}

export const workspacesListDefinition = defineWikiGroup({
  toolId: 'workspacesList',
  displayName: t('Schema.WorkspacesList.Title'),
  description: t('Schema.WorkspacesList.Description'),
  configSchema: z.object({}),
}, {
  'wiki-list': listWikis,
});
