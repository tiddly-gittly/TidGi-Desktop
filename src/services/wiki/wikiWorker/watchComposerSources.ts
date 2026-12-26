import { wikiWorkflowProtocol } from '@services/agentDefinition/wikiWorkflowProtocol';
import type { Wiki } from 'tiddlywiki';

const workflow = '$:/tags/AI/Workflow';
const provider = '$:/tags/AI/Provider';

// Match agentDefinition/wikiWorkflowSource: only the manifest is MIME-gated.
// Referenced metadata is a JSON object in the effective tiddler's raw text.
function parseMetadata(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== 'string' || value.length > 32_768) return;
  try {
    const data: unknown = JSON.parse(value);
    if (data && typeof data === 'object' && !Array.isArray(data)) return data as Record<string, unknown>;
  } catch {
    // Keep watching the invalid metadata title so an edit can repair it.
  }
}

const text = (value: unknown) => typeof value === 'string' ? value.trim() : '';
const validTitle = (title: string) => title.length <= 512 && !/[[\]\p{Cc}\p{Cf}]/u.test(title);

/** Only a changed declaration or a script/metadata tiddler that it references invalidates the pickers. */
export function watchComposerSources(wiki: Wiki) {
  function collect() {
    const titles = new Set(wiki.getTiddlersWithTag(provider));
    for (const title of wiki.getTiddlersWithTag(workflow)) {
      titles.add(title);
      const fields = wiki.getTiddler(title)?.fields;
      if (fields?.['ai-workflow'] !== wikiWorkflowProtocol || fields['draft.of'] || !validTitle(title) || title !== title.trim()) continue;
      const manifest = fields.type === 'application/json' ? parseMetadata(fields.text) : {};
      if (!manifest) continue;
      const metadataTitle = text(fields.metadata ?? manifest.metadata);
      let metadata: Record<string, unknown> | undefined = {};
      if (metadataTitle) {
        if (!validTitle(metadataTitle)) continue;
        titles.add(metadataTitle);
        const referenced = wiki.getTiddler(metadataTitle)?.fields;
        if (!referenced || referenced['draft.of']) continue;
        metadata = parseMetadata(referenced.text);
        if (!metadata) continue;
      }
      const entry = text({ ...metadata, ...manifest, ...fields }.entry);
      if (entry && validTitle(entry)) titles.add(entry);
    }
    return titles;
  }
  let known = collect();
  return (title: string) => {
    if (!known.has(title) && !wiki.getTiddlerList(title, 'tags').some(tag => tag === workflow || tag === provider)) return false;
    known = collect();
    return true;
  };
}
