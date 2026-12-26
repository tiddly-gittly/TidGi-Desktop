import type { ToolPolicy } from 'memeloop';

/** Adapter settings only. The registry, not the Persona, owns the tool catalog. */
export function desktopToolDefaults(): ToolPolicy {
  return {
    options: {
      wikiSearch: { sourceType: 'wiki' },
      mcpClient: { useHostServer: true, serverUrl: 'http://127.0.0.1:38385/mcp' },
      zxScript: { approval: { mode: 'confirm' } },
    },
  };
}
