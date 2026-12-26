import { describe, expect, it } from 'vitest';
import { arePromptConfigsEquivalent } from '../promptConfigComparison';

describe('prompt configuration semantic equality', () => {
  const inherited = { prompts: [{ id: 'system', text: 'inherited' }], promptTrees: { notes: [{ id: 'root', children: [{ id: 'child' }] }] } };
  it('ignores enabled defaults materialized by the editor', () => {
    expect(arePromptConfigsEquivalent(inherited, {
      prompts: [{ ...inherited.prompts[0], enabled: true }],
      promptTrees: { notes: [{ id: 'root', children: [{ id: 'child', enabled: true }] }] },
    })).toBe(true);
  });
  it('preserves explicitly disabled entries and user prompt edits', () => {
    expect(arePromptConfigsEquivalent(inherited, { ...inherited, prompts: [{ ...inherited.prompts[0], enabled: false }] })).toBe(false);
    expect(arePromptConfigsEquivalent(inherited, { ...inherited, promptTrees: { notes: [{ id: 'root', children: [{ id: 'child', enabled: false }] }] } })).toBe(false);
    expect(arePromptConfigsEquivalent({}, { prompts: [] })).toBe(false);
    expect(arePromptConfigsEquivalent(inherited, { ...inherited, prompts: [{ ...inherited.prompts[0], text: 'user edit' }] })).toBe(false);
  });
});
