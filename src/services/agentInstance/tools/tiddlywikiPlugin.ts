import { container } from '@services/container';
import { i18n } from '@services/libs/i18n';
import { t } from '@services/libs/i18n/placeholder';
import serviceIdentifier from '@services/serviceIdentifier';
import type { IWikiService } from '@services/wiki/interface';
import { isWikiWorkspace, type IWorkspaceService } from '@services/workspaces/interface';
import { z } from 'zod/v4';
import { wikiPromptTags } from '../wikiExtensions/guide';
import { defineDesktopTool } from './defineToolDefinition';

export const TiddlyWikiPluginParameterSchema = z.object({
  workspaceNameOrID: z.string().default('wiki').meta({
    title: t('Schema.TiddlyWikiPlugin.WorkspaceNameOrID.Title'),
    description: t('Schema.TiddlyWikiPlugin.WorkspaceNameOrID.Description'),
  }),
  dataSourceTag: z.string().default(wikiPromptTags.dataSourceTag).meta({
    title: t('Schema.TiddlyWikiPlugin.DataSourceTag.Title'),
    description: t('Schema.TiddlyWikiPlugin.DataSourceTag.Description'),
  }),
  describeTag: z.string().default(wikiPromptTags.describeTag).meta({
    title: t('Schema.TiddlyWikiPlugin.DescribeTag.Title'),
    description: t('Schema.TiddlyWikiPlugin.DescribeTag.Description'),
  }),
  actionsTag: z.string().default(wikiPromptTags.actionsTag).meta({
    title: t('Schema.TiddlyWikiPlugin.ActionsTag.Title'),
    description: t('Schema.TiddlyWikiPlugin.ActionsTag.Description'),
  }),
  toolListPosition: z.object({
    targetId: z.string().meta({
      title: t('Schema.Common.ToolListPosition.TargetIdTitle'),
      description: t('Schema.Common.ToolListPosition.TargetId'),
    }),
    position: z.enum(['before', 'after', 'child']).default('child').meta({
      title: t('Schema.Common.ToolListPosition.PositionTitle'),
      description: t('Schema.Common.ToolListPosition.Position'),
    }),
  }).optional().meta({
    title: t('Schema.Common.ToolListPositionTitle'),
    description: t('Schema.Common.ToolListPosition.Description'),
  }),
}).meta({
  title: t('Schema.TiddlyWikiPlugin.Title'),
  description: t('Schema.TiddlyWikiPlugin.Description'),
});

export type TiddlyWikiPluginParameter = z.infer<typeof TiddlyWikiPluginParameterSchema>;

export function getTiddlyWikiPluginParameterSchema() {
  return TiddlyWikiPluginParameterSchema;
}

async function resolveWiki(workspaceNameOrID: string) {
  const workspaces = await container.get<IWorkspaceService>(serviceIdentifier.Workspace).getWorkspacesAsList();
  const selected = workspaces.find(item => item.id === workspaceNameOrID) ?? workspaces.find(item => item.name === workspaceNameOrID);
  if (!selected || !isWikiWorkspace(selected)) throw new Error(i18n.t('Tool.TiddlyWikiPlugin.Error.WorkspaceNotFound', { workspaceNameOrID }));
  return { workspaceId: selected.id, wiki: container.get<IWikiService>(serviceIdentifier.Wiki) };
}

/** Explicit prompt editor placement for the TW5 #9378 guide. */
export const tiddlyWikiPluginDefinition = defineDesktopTool({
  toolId: 'tiddlywikiPlugin',
  displayName: t('Schema.TiddlyWikiPlugin.Title'),
  description: t('Schema.TiddlyWikiPlugin.Description'),
  configSchema: TiddlyWikiPluginParameterSchema,
  llmToolSchemas: {
    'tiddlywiki-plugin': z.object({
      pluginTitle: z.string().min(1).meta({
        title: t('Schema.TiddlyWikiPlugin.Tool.Parameters.pluginTitle.Title'),
        description: t('Schema.TiddlyWikiPlugin.Tool.Parameters.pluginTitle.Description'),
      }),
    }).meta({
      title: 'tiddlywiki-plugin',
      description: 'Read the data filters and available actions for a plugin from the Wiki guide.',
    }),
  },
  async onProcessPrompts({ config, injectToolList, injectContent, agentFrameworkContext }) {
    const position = config.toolListPosition;
    if (!position?.targetId) return;
    const { workspaceId, wiki } = await resolveWiki(config.workspaceNameOrID);
    const { summary: content } = await wiki.wikiOperationInServer('listWikiGuides', workspaceId, [config], agentFrameworkContext.operationSignal);
    injectToolList({ ...position, caption: 'TiddlyWiki plugins' });
    if (content) injectContent({ ...position, content });
  },
  async onResponseComplete({ toolCall, executeToolCall, agentFrameworkContext, config }) {
    if (!toolCall?.found || toolCall.toolId !== 'tiddlywiki-plugin') return;
    await executeToolCall('tiddlywiki-plugin', async ({ pluginTitle }) => {
      const settings = TiddlyWikiPluginParameterSchema.parse(config ?? {});
      const { workspaceId, wiki } = await resolveWiki(settings.workspaceNameOrID);
      const details = await wiki.wikiOperationInServer('readWikiGuide', workspaceId, [pluginTitle, undefined, settings], agentFrameworkContext.operationSignal);
      return { success: true, data: JSON.stringify(details), metadata: { workspaceId, pluginTitle } };
    });
  },
});
