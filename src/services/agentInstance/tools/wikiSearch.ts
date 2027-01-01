import { container } from '@services/container';
import type { IExternalAPIService } from '@services/externalAPI/interface';
import { t } from '@services/libs/i18n/placeholder';
import serviceIdentifier from '@services/serviceIdentifier';
import type { IWikiEmbeddingService } from '@services/wikiEmbedding/interface';
import { z } from 'zod/v4';
import { defineWikiGroup } from './wikiToolAdapter';
import { resolveWiki, wikiLiteral, wikiSubfilter } from './wikiWorkspace';

export { isWikiFilterErrorTitle } from './wikiWorkspace';

export const WikiSearchParameterSchema = z.object({
  sourceType: z.enum(['wiki']).default('wiki').meta({
    title: t('Schema.WikiSearch.SourceTypeTitle'),
    description: t('Schema.WikiSearch.SourceType'),
  }),
  toolResultDuration: z.number().optional().default(1).meta({
    title: t('Schema.WikiSearch.ToolResultDurationTitle'),
    description: t('Schema.WikiSearch.ToolResultDuration'),
  }),
}).meta({
  title: t('Schema.WikiSearch.Title'),
  description: t('Schema.WikiSearch.Description'),
});

export type WikiSearchParameter = z.infer<typeof WikiSearchParameterSchema>;

export function getWikiSearchParameterSchema() {
  return WikiSearchParameterSchema;
}

async function embeddings(signal?: AbortSignal) {
  const config = await container.get<IExternalAPIService>(serviceIdentifier.ExternalAPI).getAIConfig();
  signal?.throwIfAborted();
  if (!config) throw new Error('Configure an embedding model first.');
  return { config, service: container.get<IWikiEmbeddingService>(serviceIdentifier.WikiEmbedding) };
}

export const wikiSearchDefinition = defineWikiGroup({
  toolId: 'wikiSearch',
  displayName: t('Schema.WikiSearch.Title'),
  description: t('Schema.WikiSearch.Description'),
  configSchema: WikiSearchParameterSchema,
}, {
  async 'tiddler-search'(input, invocation) {
    const { workspace, scope, privateWiki, filter, fieldsFor, signal } = await resolveWiki(input.workspaceId, invocation);
    const { limit = 10 } = input;
    const scores = new Map<string, number>();
    let titles: string[];
    if (input.mode === 'vector') {
      if (privateWiki) throw new Error('Vector search requires a Desktop Wiki.');
      const { config, service } = await embeddings(signal);
      const hits = await service.searchSimilar(workspace.id, input.query, config, limit, input.threshold ?? 0.7);
      signal?.throwIfAborted();
      for (const { record, similarity } of hits) {
        if (record.workspaceId === workspace.id && !scores.has(record.tiddlerTitle)) scores.set(record.tiddlerTitle, similarity);
      }
      titles = [...scores.keys()].slice(0, limit);
      if (scope && titles.length) titles = await filter(titles.map(wikiLiteral).join(' '));
    } else {
      const expression = input.mode === 'filter'
        ? wikiSubfilter(input.filter)
        : `${wikiLiteral(input.query)} :map:flat[all[tiddlers]!is[system]!has[draft.of]search:title,text,tags:literal<currentTiddler>] +[!is[blank]]`;
      titles = await filter(`${expression} +[limit[${limit}]]`);
    }
    const text = new Map((await fieldsFor(titles)).map(row => [row.title, row.text]));
    // The shared handoff loop recognizes a successful search by its tiddlers array.
    return { workspaceId: workspace.id, mode: input.mode ?? 'keyword', tiddlers: titles.map(title => ({ title, text: text.get(title), similarity: scores.get(title) })) };
  },
  async 'tiddler-read'({ workspaceId, title }, invocation) {
    const { workspace, read } = await resolveWiki(workspaceId, invocation);
    return { workspaceId: workspace.id, tiddler: await read(title) };
  },
  async 'wiki-reindex'({ workspaceId, forceUpdate = false }, invocation) {
    const { workspace, scope, privateWiki, signal } = await resolveWiki(workspaceId, invocation);
    if (scope || privateWiki) throw new Error('Reindexing requires a main Wiki workspace.');
    const { config, service } = await embeddings(signal);
    await service.generateEmbeddings(workspace.id, config, forceUpdate);
    signal?.throwIfAborted();
    const { totalEmbeddings, totalNotes } = await service.getEmbeddingStats(workspace.id);
    return { workspaceId: workspace.id, totalEmbeddings, totalNotes, forceUpdate };
  },
});
