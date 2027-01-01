import { z } from 'zod/v4';
import { resolveConversationPath } from './conversationFolder';
import { createLocalWiki } from './localWiki';
import { defineWikiGroup } from './wikiToolAdapter';

export const wikiCreateDefinition = defineWikiGroup({
  toolId: 'wiki-create',
  displayName: 'Create or open a local Wiki',
  description: 'Create a local folder Wiki or reuse an existing project Wiki without switching the active workspace or conversation.',
  configSchema: z.object({}),
}, {
  async 'wiki-create'({ folder }, invocation) {
    const destination = await resolveConversationPath(invocation?.conversationId, folder);
    const workspace = await createLocalWiki(destination, invocation?.signal);
    return { workspaceId: workspace.id, title: workspace.name, folder: workspace.wikiFolderLocation };
  },
});
