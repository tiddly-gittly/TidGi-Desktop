import type { AgentModelConfig, ProviderAccountConfig } from 'memeloop';
import { describe, expect, it, vi } from 'vitest';
import { createDesktopConversationModelParameters } from '../conversationModelParameters';

const selection: AgentModelConfig = { providerId: 'provider', modelId: 'model', parameters: { topP: 0.7, reasoningEffort: 'high' } };
const accounts: ProviderAccountConfig[] = [{
  providerId: 'provider',
  providerType: 'openai',
  secretRef: 'private-reference',
  baseUrl: 'https://private-host',
  models: [{ modelId: 'model', wireModelId: 'wire', apiMode: 'responses', requestDefaults: { temperature: 0.4, maxOutputTokens: 1234 } }],
  catalogProvider: {
    id: 'catalog',
    name: 'Catalog',
    env: ['PRIVATE_API_KEY'],
    models: [{ id: 'model', name: 'Model', reasoning: true, reasoningEfforts: ['low', 'high'], attachment: false, toolCall: true, temperature: true, limit: { output: 4321 } }],
  },
}];

function fixture() {
  let override: AgentModelConfig | undefined;
  const updateAgent = vi.fn(async (_id: string, update: { modelConfig?: AgentModelConfig }) => {
    override = update.modelConfig;
  });
  const options = {
    deviceNetworkService: {
      getLocalIdentity: vi.fn().mockResolvedValue({ peerId: 'desktop' }),
      listSharedModelAccounts: vi.fn().mockResolvedValue([]),
    },
    agentInstanceService: {
      getAgentMetadata: vi.fn(async () => ({ id: 'conversation', agentDefId: 'definition', modelConfig: override })),
      updateAgent,
    },
    agentDefinitionService: { getAgentDef: vi.fn().mockResolvedValue({ id: 'definition' }) },
    externalAPIService: { getAIConfig: vi.fn().mockResolvedValue({ default: selection }), getProviderAccounts: vi.fn().mockResolvedValue(accounts) },
  };
  // Only the narrow service methods above are exercised by this adapter.
  const host = createDesktopConversationModelParameters(options as unknown as Parameters<typeof createDesktopConversationModelParameters>[0]);
  return { host, options, updateAgent };
}

describe('Desktop conversation model parameter host', () => {
  it('keeps the remote owner when editing parameters and rejects an identically named model on another owner', async () => {
    const { host, options, updateAgent } = fixture();
    const remote = { ...selection, ownerPeerId: 'remote' };
    options.agentDefinitionService.getAgentDef.mockResolvedValue({ modelConfig: remote });
    options.deviceNetworkService.listSharedModelAccounts.mockResolvedValue([{
      ...accounts[0],
      ownerPeerId: 'remote',
      catalogProvider: {
        ...accounts[0].catalogProvider,
        parameterDefaults: { reasoningEfforts: ['high'] },
        models: [{ ...accounts[0].catalogProvider!.models[0], reasoningEfforts: undefined, name: 'Remote model' }],
      },
    }]);
    expect((await host.get('conversation')).model).toMatchObject({ name: 'Remote model', reasoningEfforts: ['high'] });
    await expect(host.set('conversation', { ...remote, ownerPeerId: 'desktop' })).rejects.toThrow('conversation_model_changed');
    await host.set('conversation', remote);
    expect(updateAgent).toHaveBeenCalledWith('conversation', { modelConfig: remote });
    expect(options.externalAPIService.getProviderAccounts).not.toHaveBeenCalled();
  });

  it('uses wire metadata for aliases and prefers explicit logical metadata regardless of catalog order', async () => {
    const { host, options, updateAgent } = fixture();
    const models = [...accounts[0].catalogProvider!.models];
    const aliasedAccounts = [{ ...accounts[0], catalogProvider: { ...accounts[0].catalogProvider!, models } }];
    const logical = models[0];
    models.splice(0, 1, { ...logical, id: 'wire', name: 'Wire model' });
    options.externalAPIService.getProviderAccounts.mockResolvedValue(aliasedAccounts);
    expect((await host.get('conversation')).model?.name).toBe('Wire model');
    await host.set('conversation', { ...selection, parameters: { reasoningEffort: 'low' } });
    expect(updateAgent).toHaveBeenCalledOnce();
    models.push({ ...logical, temperature: false, reasoningEfforts: ['high'] });
    expect((await host.get('conversation')).model?.name).toBe('Model');
    await expect(host.set('conversation', { ...selection, parameters: { temperature: 0.6 } })).rejects.toThrow('conversation_model_temperature_unsupported');
  });

  it('resolves actual inherited config and route defaults without exposing credentials', async () => {
    const { host } = fixture();
    const result = await host.get('conversation');
    expect(result.selection.parameters).toEqual({ temperature: 0.4, maxOutputTokens: 1234, topP: 0.7, reasoningEffort: 'high' });
    expect(result.model?.reasoningEfforts).toEqual(['low', 'high']);
    const json = JSON.stringify(result);
    expect(json).not.toContain('private');
    expect(json).not.toContain('PRIVATE_API_KEY');
    expect(json).not.toContain('wire');
  });

  it('persists only the selected conversation override and preserves other parameters', async () => {
    const { host, updateAgent, options } = fixture();
    const current = await host.get('conversation');
    const changed = { ...current.selection, parameters: { ...current.selection.parameters, reasoningEffort: 'low' as const } };
    expect((await host.set('conversation', changed)).selection).toEqual(changed);
    expect(updateAgent).toHaveBeenCalledWith('conversation', { modelConfig: changed });
    options.externalAPIService.getAIConfig.mockResolvedValue({ default: { providerId: 'new-global', modelId: 'different' } });
    expect((await host.get('conversation')).selection).toEqual(changed);
  });

  it('rejects stale model identities and unsupported values before mutating', async () => {
    const { host, updateAgent } = fixture();
    await expect(host.set('conversation', { ...selection, modelId: 'other' })).rejects.toThrow('conversation_model_changed');
    await expect(host.set('conversation', { ...selection, parameters: { reasoningEffort: 'minimal' } })).rejects.toThrow('conversation_model_reasoning_unsupported');
    await expect(host.set('conversation', { ...selection, parameters: { maxOutputTokens: 5000 } })).rejects.toThrow('conversation_model_output_limit');
    expect(updateAgent).not.toHaveBeenCalled();
  });
});
