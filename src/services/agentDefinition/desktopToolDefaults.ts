import type { AgentDefinitionToolConfig } from 'memeloop';

/** Fresh, host-local adapter configuration. Never persist these as a persona's requirements. */
export function desktopToolDefaults(): AgentDefinitionToolConfig[] {
  return [
    { toolId: 'workspacesList', parameters: { workspacesListParam: { targetId: 'builtin-system', position: 'after' } } },
    { toolId: 'wikiSearch', parameters: { wikiSearchParam: { sourceType: 'wiki' } } },
    { toolId: 'wikiOperation', parameters: { wikiOperationParam: {} } },
    { toolId: 'getErrors', parameters: { getErrorsParam: {} } },
    { toolId: 'git', parameters: { gitParam: {} } },
    { toolId: 'webFetch', parameters: { webFetchParam: {} } },
    { toolId: 'mcpClient', parameters: { mcpClientParam: { useHostServer: true, serverUrl: 'http://127.0.0.1:38385/mcp' } } },
    { toolId: 'spawnAgent', parameters: { spawnAgentParam: {} } },
    { toolId: 'ask-question', parameters: { 'ask-questionParam': {} } },
    { toolId: 'zxScript', parameters: { zxScriptParam: {}, approval: { mode: 'confirm' } } },
    { toolId: 'alarmClock', parameters: { alarmClockParam: {} } },
    { toolId: 'conversationTrash', parameters: { conversationTrashParam: {} } },
    { toolId: 'updateConversationIdentity', parameters: { updateConversationIdentityParam: {} } },
  ];
}
