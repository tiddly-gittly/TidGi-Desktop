import { describe, expect, it } from 'vitest';
import { arePromptConfigsEquivalent } from '../promptConfigComparison';

describe('prompt configuration semantic equality', () => {
  const inherited = { prompts: [{ id: 'system', text: 'inherited' }], plugins: [{ id: 'wiki-search', toolId: 'wikiSearch' }] };
  it('ignores enabled defaults materialized by the editor', () => {
    expect(arePromptConfigsEquivalent(inherited, { prompts: [{ ...inherited.prompts[0], enabled: true }], plugins: [{ ...inherited.plugins[0], enabled: true }] })).toBe(true);
  });
  it('preserves explicitly disabled entries and user prompt edits', () => {
    expect(arePromptConfigsEquivalent(inherited, { ...inherited, prompts: [{ ...inherited.prompts[0], enabled: false }] })).toBe(false);
    expect(arePromptConfigsEquivalent(inherited, { ...inherited, plugins: [{ ...inherited.plugins[0], enabled: false }] })).toBe(false);
    expect(arePromptConfigsEquivalent(inherited, { ...inherited, prompts: [{ ...inherited.prompts[0], text: 'user edit' }] })).toBe(false);
  });
});
