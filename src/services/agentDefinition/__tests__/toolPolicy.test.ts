import { expect, it } from 'vitest';
import { resolveDesktopToolPolicy } from '../toolPolicy';

it('a conversation cannot broaden tool selection or clear a host denial', () => {
  const host = { allowedTools: ['wikiSearch', 'git', 'webFetch'], disabledTools: ['git'] };
  const selected = { allowedTools: ['git', 'zxScript', 'webFetch', 'wikiSearch'], disabledTools: ['wikiSearch'] };
  expect(resolveDesktopToolPolicy(host, selected)).toMatchObject({
    allowedTools: ['webFetch'],
    disabledTools: ['git', 'git-run', 'wikiSearch'],
  });
  expect(resolveDesktopToolPolicy(host, { disabledTools: [] }).disabledTools).toEqual(['git', 'git-run']);
  expect(resolveDesktopToolPolicy(host, { allowedTools: [] }).allowedTools).toEqual([]);
  expect(resolveDesktopToolPolicy({}, {}).allowedTools).toBeUndefined();
});

it('keeps host script restrictions and requires confirmation even for saved auto-approval patterns', () => {
  const host = { options: { zxScript: { approval: { denyPatterns: ['blocked'], timeoutMs: 3000 } } } };
  const chat = { options: { zxScript: { approval: { mode: 'auto', allowPatterns: ['*'], denyPatterns: [] } }, wikiSearch: { limit: 3 } } };
  const resolved = resolveDesktopToolPolicy(host, chat);
  expect(resolved.options?.zxScript.approval).toEqual({ mode: 'confirm', denyPatterns: ['blocked'], timeoutMs: 3000 });
  expect(resolved.options?.wikiSearch).toEqual({ sourceType: 'wiki', limit: 3 });
  expect(chat.options.zxScript.approval.mode).toBe('auto');
});

it('preserves non-script host approvals and merges per-tool options without granting local approvals', () => {
  const approval = { mode: 'confirm', denyPatterns: ['private'] };
  const resolved = resolveDesktopToolPolicy(
    { options: { wikiSearch: { approval, limit: 10 }, git: { approval } } },
    { options: { wikiSearch: { approval: { mode: 'auto' }, limit: 2 }, git: { depth: 1 }, webFetch: { approval: { mode: 'auto' } } } },
  );
  expect(resolved.options?.wikiSearch).toEqual({ sourceType: 'wiki', approval, limit: 2 });
  expect(resolved.options?.git).toEqual({ approval, depth: 1 });
  expect(resolved.options?.webFetch).not.toHaveProperty('approval');
});
