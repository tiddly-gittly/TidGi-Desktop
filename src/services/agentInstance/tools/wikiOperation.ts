import { WikiChannel } from '@/constants/channels';
import { t } from '@services/libs/i18n/placeholder';
import { z } from 'zod/v4';
import { defineWikiGroup } from './wikiToolAdapter';
import { resolveWiki } from './wikiWorkspace';

export const WikiOperationParameterSchema = z.object({
  toolResultDuration: z.number().optional().default(1).meta({
    title: t('Schema.WikiOperation.ToolResultDurationTitle'),
    description: t('Schema.WikiOperation.ToolResultDuration'),
  }),
}).meta({
  title: t('Schema.WikiOperation.Title'),
  description: t('Schema.WikiOperation.Description'),
});

export type WikiOperationParameter = z.infer<typeof WikiOperationParameterSchema>;

export function getWikiOperationParameterSchema() {
  return WikiOperationParameterSchema;
}

export const wikiOperationDefinition = defineWikiGroup({
  toolId: 'wikiOperation',
  displayName: t('Schema.WikiOperation.Title'),
  description: t('Schema.WikiOperation.Description'),
  configSchema: WikiOperationParameterSchema,
}, {
  async 'tiddler-put'({ workspaceId, title, text, tags, fields }, invocation) {
    const { workspace, wiki, privateWiki, signal } = await resolveWiki(workspaceId, invocation, 'put');
    // Only the legacy Worker RPC needs JSON strings. The model supplies typed fields.
    const extra = { ...fields, ...(tags && { tags }) };
    if (privateWiki) {
      if (fields?.['module-type'] || fields?.['plugin-type']) throw new Error('Agent Wiki notes cannot install modules or plugins.');
      await privateWiki.save(title, text, extra, signal);
    } else {
      await wiki.wikiOperationInServer(WikiChannel.addTiddler, workspace.id, [title, text, JSON.stringify(extra), JSON.stringify({ withDate: true })], signal);
    }
    return { workspaceId: workspace.id, title, ok: true, saved: true };
  },
  async 'tiddler-delete'({ workspaceId, title }, invocation) {
    const { workspace, wiki, privateWiki, signal } = await resolveWiki(workspaceId, invocation, 'write');
    if (privateWiki) return { workspaceId: workspace.id, title, deleted: await privateWiki.remove(title, signal) };
    await wiki.wikiOperationInServer(WikiChannel.deleteTiddler, workspace.id, [title], signal);
    return { workspaceId: workspace.id, title, deleted: true };
  },
});
