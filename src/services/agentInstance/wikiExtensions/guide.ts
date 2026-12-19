import { createHash } from 'node:crypto';
import type { ITiddlerFields, Wiki } from 'tiddlywiki';

export const wikiPromptTags = {
  describeTag: '$:/tags/AI/Prompt/Describe',
  dataSourceTag: '$:/tags/AI/Prompt/DataSource',
  actionsTag: '$:/tags/AI/Prompt/Actions',
};

function promptSource(wiki: Wiki, fields: ITiddlerFields) {
  const { title, plugin } = fields;
  // TW retains the underlying shadow source even when a local tiddler overrides it.
  const shadow = wiki.getShadowSource(title);
  const owner = shadow ?? title.match(/^\$:\/plugins\/[^/]+\/[^/]+/u)?.[0] ?? title;
  if (plugin !== undefined && plugin !== '' && plugin !== owner) return;
  // Keep loose local guides, but never let a lookalike title extend an installed plugin.
  if (!shadow && wiki.getPluginInfo(owner)) return;
  const origin = shadow ? (wiki.tiddlerExists(title) ? 'override' : 'shadow') : 'local';
  return { owner, origin };
}

/** Only the descriptions and revision leave the Wiki process during discovery. */
export function wikiGuide(wiki: Wiki, tags = wikiPromptTags) {
  const read = (tag: string) =>
    wiki.getTiddlersWithTag(tag).flatMap(title => {
      const tiddler = wiki.getTiddler(title);
      if (!tiddler || tiddler.isDraft()) return [];
      const source = promptSource(wiki, tiddler.fields);
      if (!source) return [];
      const { text, filter } = tiddler.fields;
      return [{ ...source, value: { title, text, ...(typeof filter === 'string' && { filter }) } }];
    });
  const build = () => {
    const descriptions = read(tags.describeTag);
    const plugins = new Set(descriptions.map(entry => entry.owner));
    const summary = descriptions.map(({ owner, value }) => `${owner}: ${value.text ?? ''}`).join('\n');
    const collect = (tag: string) => read(tag).filter(entry => plugins.has(entry.owner));
    const sources = collect(tags.dataSourceTag);
    const actions = collect(tags.actionsTag);
    const revision = createHash('sha256').update(JSON.stringify([descriptions, sources, actions])).digest('hex');
    return {
      directory: { summary, revision },
      instructions(pluginTitle: string, expectedRevision?: string) {
        if (!plugins.has(pluginTitle) || (expectedRevision && revision !== expectedRevision)) throw new Error('rpc_resource_not_found');
        const select = (items: typeof sources) => items.filter(item => item.owner === pluginTitle).map(item => item.value);
        return { pluginTitle, dataSources: select(sources), actions: select(actions) };
      },
    };
  };
  return tags === wikiPromptTags ? wiki.getGlobalCache('tidgi-agent-guide', build) : build();
}
