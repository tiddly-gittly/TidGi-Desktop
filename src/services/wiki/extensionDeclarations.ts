import { WIKI_EXTENSION_PAGE_SIZE as pageSize } from '@/constants/agent';
import { WikiChannel } from '@/constants/channels';
import type { IWikiService } from './interface';

export const isWikiExtensionTitle = (title: string) => !!title && title.length <= 512 && !/[[\]\p{Cc}\p{Cf}]/u.test(title);

/** Read effective tagged tiddlers, including plugin shadows. Keep only titles between pages. */
export async function* extensionPages(
  wiki: Pick<IWikiService, 'wikiOperationInServer'>,
  workspaceId: string,
  kind: 'Workflow' | 'Provider',
  { title, signal }: { title?: string; signal?: AbortSignal } = {},
) {
  if (title !== undefined && !isWikiExtensionTitle(title)) return;
  const tag = `$:/tags/AI/${kind}`;
  const filter = `tag[${tag}]!is[draft]`;
  const seen = new Set<string>();
  for (let offset = 0;; offset += pageSize) {
    signal?.throwIfAborted();
    const query = title
      ? `[[${title}]${filter}]`
      : `[all[tiddlers+shadows]${filter}sort[title]${offset ? `rest[${offset}]` : ''}limit[${pageSize}]]`;
    const page = await wiki.wikiOperationInServer(WikiChannel.getTiddlersAsJson, workspaceId, [query], signal);
    if (!page?.length || page.length > (title ? 1 : pageSize)) return;
    const before = seen.size;
    const entries = page.filter(item => {
      if (!item.title || seen.has(item.title)) return false;
      seen.add(item.title);
      return (!title || title === item.title) && !item['draft.of'] && Array.isArray(item.tags) && item.tags.includes(tag);
    });
    if (seen.size === before) return;
    yield entries;
    if (title || page.length < pageSize) return;
  }
}
