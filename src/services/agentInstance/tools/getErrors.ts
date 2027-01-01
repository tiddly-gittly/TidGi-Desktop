import { WikiChannel } from '@/constants/channels';
import { z } from 'zod/v4';
import { defineWikiGroup } from './wikiToolAdapter';
import { resolveWiki } from './wikiWorkspace';

export const GetErrorsParameterSchema = z.object({
  toolResultDuration: z.number().optional().default(1).meta({ title: 'Tool result duration', description: 'Rounds this result stays in context' }),
}).meta({ title: 'Get Errors Config', description: 'Configuration for wiki render errors tool' });

export type GetErrorsParameter = z.infer<typeof GetErrorsParameterSchema>;

export const getErrorsDefinition = defineWikiGroup({
  toolId: 'getErrors',
  displayName: 'Wiki Get Errors',
  description: 'Render one tiddler or the 10 most recent notes and check for errors or warnings',
  configSchema: GetErrorsParameterSchema,
}, {
  async 'tiddler-errors'({ workspaceId, title }, invocation) {
    const { workspace, scope, wiki, privateWiki, read, filter, fieldsFor, signal } = await resolveWiki(workspaceId, invocation);
    // The render RPC can transclude arbitrary tiddlers from its worker; it cannot
    // provide the scoped view used by a sub-Wiki filter.
    if (scope) throw new Error('Rendering requires a main Wiki workspace.');
    const notes = title === undefined
      ? await fieldsFor(await filter('[!is[system]!has[draft.of]!sort[modified]limit[10]]'))
      : [await read(title)];
    const items = [];
    for (const note of notes) {
      signal?.throwIfAborted();
      try {
        const html = privateWiki
          ? privateWiki.wiki.renderTiddler('text/html', note.title)
          : await wiki.wikiOperationInServer(WikiChannel.renderWikiText, workspace.id, [note.text ?? ''], signal);
        const pattern = /<span class="tc-error">([\s\S]*?)<\/span>|Error:|undefined widget|Missing tiddler|Recursive transclusion/giu;
        const errors = [];
        for (const match of html.matchAll(pattern)) {
          errors.push((match[1] || match[0]).slice(0, 500));
          if (errors.length === 20) break;
        }
        if (errors.length) items.push({ title: note.title, errors });
      } catch {
        signal?.throwIfAborted();
        items.push({ title: note.title, errors: ['Rendering failed.'] });
      }
    }
    return { workspaceId: workspace.id, checked: notes.length, items };
  },
});
