import { z } from 'zod/v4';
import { defineWikiGroup } from './wikiToolAdapter';
import { resolveWiki } from './wikiWorkspace';

export const RecentParameterSchema = z.object({
  toolResultDuration: z.number().optional().default(1).meta({ title: 'Tool result duration', description: 'Rounds this result stays in context' }),
}).meta({ title: 'Recent Tool Config', description: 'Configuration for wiki recent changes tool' });

export type RecentParameter = z.infer<typeof RecentParameterSchema>;

export const recentDefinition = defineWikiGroup({
  toolId: 'recent',
  displayName: 'Wiki Recent Changes',
  description: 'Get recently modified tiddlers sorted by modification time',
  configSchema: RecentParameterSchema,
}, {
  async 'tiddler-recent'({ workspaceId, limit = 20, daysAgo }, invocation) {
    const { workspace, filter } = await resolveWiki(workspaceId, invocation);
    const interval = daysAgo === undefined ? '' : `days:modified[-${daysAgo}]`;
    const items = await filter(`[!is[system]!has[draft.of]${interval}!sort[modified]limit[${limit}]]`);
    return { workspaceId: workspace.id, items };
  },
});
