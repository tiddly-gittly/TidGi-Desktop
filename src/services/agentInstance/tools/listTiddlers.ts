import type { WikiToolInputs } from '@memeloop/tiddlywiki';
import { z } from 'zod/v4';
import { defineWikiGroup } from './wikiToolAdapter';
import { resolveWiki, wikiSubfilter } from './wikiWorkspace';

export const ListTiddlersParameterSchema = z.object({
  toolResultDuration: z.number().optional().default(1).meta({ title: 'Tool result duration', description: 'Rounds this result stays in context' }),
}).meta({ title: 'List Tiddlers Config', description: 'Configuration for wiki list tiddlers tool' });

export type ListTiddlersParameter = z.infer<typeof ListTiddlersParameterSchema>;

function listFilter(input: WikiToolInputs['tiddler-list']) {
  const runs = [input.filter ? wikiSubfilter(input.filter) : '[!is[system]!has[draft.of]sort[title]]'];
  for (const key of ['tag', 'type', 'prefix'] as const) {
    const value = input[key];
    if (!value) continue;
    if (!value.includes(']')) {
      runs.push(`+[${key}[${value}]]`);
      continue;
    }
    // A closing bracket cannot occur inside a filter operand. Match TW's
    // encodeURIComponentExtended for these unusual field values (also on TW 5.3).
    const encoded = encodeURIComponent(value).replace(/[!'()*]/gu, char => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
    const field = key === 'tag' ? 'tags[]' : key === 'type' ? 'get[type]' : '';
    runs.push(`:filter[${field}encodeuricomponent[]${key === 'prefix' ? 'prefix' : 'match'}[${encoded}]]`);
  }
  return runs.join(' ');
}

export const listTiddlersDefinition = defineWikiGroup({
  toolId: 'listTiddlers',
  displayName: 'Wiki List Tiddlers',
  description: 'List tiddlers with selected fields or enumerate installed plugins',
  configSchema: ListTiddlersParameterSchema,
}, {
  async 'tiddler-list'(input, invocation) {
    const { workspace, scope, fieldsFor, filter } = await resolveWiki(input.workspaceId, invocation);
    const { offset = 0, limit = 50, fields = ['title', 'tags', 'modified'] } = input;
    const expression = listFilter(input);
    // The scoped worker drops non-title results (including count[]). Count only
    // after its ownership check. For a main Wiki keep large result sets in the worker.
    const scoped = scope ? await filter(expression) : undefined;
    const titles = scoped ? scoped.slice(offset, offset + limit) : await filter(`${expression} +[rest[${offset}]limit[${limit}]]`);
    const total = scoped?.length ?? Number((await filter(`${expression} +[count[]]`))[0] ?? 0);
    const items = fields.length === 1 && fields[0] === 'title'
      ? titles.map(title => ({ title }))
      : (await fieldsFor(titles)).map(row => Object.fromEntries(fields.filter(field => Object.hasOwn(row, field)).map(field => [field, row[field]])));
    const nextOffset = offset + titles.length;
    return { workspaceId: workspace.id, items, total, offset, ...(nextOffset < total && titles.length > 0 && { nextOffset }) };
  },
  async 'wiki-list-plugins'({ workspaceId }, invocation) {
    const { workspace, filter } = await resolveWiki(workspaceId, invocation);
    // Read the running Wiki's plugin tiddlers, not the directory of AI guides or a
    // filesystem path convention. Never transfer the bundled JavaScript bodies.
    const items = await filter('[plugin-type[plugin]!has[draft.of]sort[title]]');
    return { workspaceId: workspace.id, items, total: items.length };
  },
});
