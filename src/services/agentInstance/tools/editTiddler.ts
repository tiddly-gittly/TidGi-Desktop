import { WikiChannel } from '@/constants/channels';
import { z } from 'zod/v4';
import { defineWikiGroup } from './wikiToolAdapter';
import { resolveWiki } from './wikiWorkspace';

export const EditTiddlerParameterSchema = z.object({
  toolResultDuration: z.number().optional().default(1).meta({ title: 'Tool result duration', description: 'Rounds this result stays in context' }),
}).meta({ title: 'Edit Tiddler Tool Config', description: 'Configuration for the tiddler range-edit tool' });

export type EditTiddlerParameter = z.infer<typeof EditTiddlerParameterSchema>;

export const editTiddlerDefinition = defineWikiGroup({
  toolId: 'editTiddler',
  displayName: 'Edit Tiddler (Range Replace)',
  description: 'Replace a unique substring inside a tiddler — returns a diff with +/- counts',
  configSchema: EditTiddlerParameterSchema,
}, {
  async 'tiddler-patch'({ workspaceId, title, oldString, newString }, invocation) {
    const { workspace, wiki, privateWiki, signal } = await resolveWiki(workspaceId, invocation, 'write');
    const text = privateWiki ? privateWiki.wiki.getTiddler(title)?.fields.text : await wiki.wikiOperationInServer(WikiChannel.getTiddlerText, workspace.id, [title], signal);
    signal?.throwIfAborted();
    if (typeof text !== 'string') throw new Error('Tiddler not found. Use tiddler-put to create it.');
    const start = text.indexOf(oldString);
    if (start < 0) throw new Error('oldString not found. Use tiddler-read to check the current text.');
    if (text.indexOf(oldString, start + 1) !== -1) throw new Error('oldString matches multiple locations. Include more surrounding context.');
    const before = text.slice(0, start);
    const updated = before + newString + text.slice(start + oldString.length);
    if (privateWiki) await privateWiki.save(title, updated, {}, signal, text);
    else await wiki.wikiOperationInServer(WikiChannel.setTiddlerText, workspace.id, [title, updated], signal);

    const line = before.split('\n').length;
    const removed = oldString.split('\n');
    const added = newString === '' ? [] : newString.split('\n');
    return {
      ok: true,
      type: 'edit-tiddler-diff',
      title,
      workspaceId: workspace.id,
      workspaceName: workspace.name,
      linesAdded: added.length,
      linesRemoved: removed.length,
      diffSummary: [
        `@@ -${line},${removed.length} +${line},${added.length} @@`,
        ...removed.map(item => `- ${item}`),
        ...added.map(item => `+ ${item}`),
      ].join('\n'),
    };
  },
});
