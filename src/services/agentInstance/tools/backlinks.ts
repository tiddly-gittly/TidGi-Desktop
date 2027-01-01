import { z } from 'zod/v4';
import { defineWikiGroup } from './wikiToolAdapter';
import { resolveWiki, wikiLiteral } from './wikiWorkspace';

export const BacklinksParameterSchema = z.object({
  toolResultDuration: z.number().optional().default(1).meta({ title: 'Tool result duration', description: 'Rounds this result stays in context' }),
}).meta({ title: 'Backlinks Tool Config', description: 'Configuration for wiki backlinks tool' });

export type BacklinksParameter = z.infer<typeof BacklinksParameterSchema>;

export const backlinksDefinition = defineWikiGroup({
  toolId: 'backlinks',
  displayName: 'Wiki Backlinks',
  description: 'Find tiddlers that link to a given tiddler',
  configSchema: BacklinksParameterSchema,
}, {
  async 'tiddler-backlinks'({ workspaceId, title, limit = 20 }, invocation) {
    const { workspace, filter } = await resolveWiki(workspaceId, invocation);
    // backlinks[] operates on the incoming titles, not on an operand.
    const items = await filter(`${wikiLiteral(title)} +[backlinks[]limit[${limit}]]`);
    return { workspaceId: workspace.id, title, items };
  },
});
