import { isEqual } from 'lodash';
import type { PersonaContributions, PromptNode } from 'memeloop';

function normalizeNode(entry: PromptNode): PromptNode {
  const normalized = { ...entry };
  if (normalized.enabled === true) delete normalized.enabled;
  if (entry.children) normalized.children = entry.children.map(normalizeNode);
  return normalized;
}

/** Form initialization materializes enabled=true; omission has the same execution semantics. */
export function arePromptConfigsEquivalent(left: PersonaContributions | undefined, right: PersonaContributions | undefined): boolean {
  const normalize = (config: PersonaContributions | undefined) =>
    config == null ? config : {
      ...config,
      prompts: config.prompts?.map(normalizeNode),
      promptTrees: config.promptTrees && Object.fromEntries(Object.entries(config.promptTrees).map(([name, nodes]) => [name, nodes.map(normalizeNode)])),
    };
  return isEqual(normalize(left), normalize(right));
}
