import { z } from 'zod/v4';
import { defineWikiGroup } from './wikiToolAdapter';
import { resolveWiki, wikiLiteral } from './wikiWorkspace';

export const TocParameterSchema = z.object({
  toolResultDuration: z.number().optional().default(1).meta({ title: 'Tool result duration', description: 'Rounds this result stays in context' }),
}).meta({ title: 'TOC Tool Config', description: 'Configuration for wiki tag tree / TOC tool' });

export type TocParameter = z.infer<typeof TocParameterSchema>;

export const tocDefinition = defineWikiGroup({
  toolId: 'toc',
  displayName: 'Wiki TOC / Tag Tree',
  description: 'Get the hierarchical tag tree (table of contents) rooted at a tiddler',
  configSchema: TocParameterSchema,
}, {
  async 'tiddler-tree'({ workspaceId, root, depth = 3 }, invocation) {
    const { workspace, filter } = await resolveWiki(workspaceId, invocation);
    // Breadth-first: expand shared descendants at their shallowest depth, never follow a cycle.
    const queue = [{ title: root, level: 0 }];
    const seen = new Set([root]);
    const items: Array<{ title: string; parent: string; level: number }> = [];
    const maxEdges = 200;
    for (const { title: parent, level } of queue) {
      if (level >= depth) break;
      const children = await filter(`${wikiLiteral(parent)} +[tagging[]!has[draft.of]sort[title]limit[${maxEdges + 1}]]`);
      for (const title of children) {
        if (items.length === maxEdges) return { workspaceId: workspace.id, root, items, truncated: true };
        items.push({ title, parent, level: level + 1 });
        if (seen.has(title)) continue;
        seen.add(title);
        queue.push({ title, level: level + 1 });
      }
    }
    return { workspaceId: workspace.id, root, items, truncated: false };
  },
});
