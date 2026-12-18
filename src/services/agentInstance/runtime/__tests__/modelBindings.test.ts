import type { ILLMProvider, ProviderAccountConfig } from 'memeloop';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { container } from '@services/container';
import type { IExternalAPIService } from '@services/externalAPI/interface';
import serviceIdentifier from '@services/serviceIdentifier';
import { createDesktopModelBindings, createDesktopModelSource, resolveDesktopSmallModelRoute } from '../runtime';

describe('createDesktopModelBindings', () => {
  let externalAPIService: IExternalAPIService;

  beforeEach(() => {
    externalAPIService = container.get<IExternalAPIService>(serviceIdentifier.ExternalAPI);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('registers exact logical/wire/API routes and forwards the canonical model config', async () => {
    const accounts: ProviderAccountConfig[] = [{
      providerId: 'test-provider',
      providerType: 'openai-compatible',
      baseUrl: 'https://models.example.test',
      secretRef: 'ai-provider/test-provider',
      enabled: true,
      models: [
        { modelId: 'gpt-5.6-sol', wireModelId: 'gpt-5.6-sol', apiMode: 'responses' },
        { modelId: 'deepseek/v4', wireModelId: 'deepseek/v4', apiMode: 'chat-completions' },
      ],
    }];
    vi.spyOn(externalAPIService, 'getProviderAccounts').mockResolvedValue(accounts);
    vi.spyOn(externalAPIService, 'getAIConfig').mockResolvedValue({
      default: {
        providerId: 'test-provider',
        modelId: 'gpt-5.6-sol',
        parameters: { temperature: 0.2, maxOutputTokens: 32_768, topP: 0.95, reasoningEffort: 'high' },
      },
    });

    const bindings = await createDesktopModelBindings(externalAPIService);

    expect(bindings.defaultModelConfig).toEqual({
      providerId: 'test-provider',
      modelId: 'gpt-5.6-sol',
      parameters: { temperature: 0.2, maxOutputTokens: 32_768, topP: 0.95, reasoningEffort: 'high' },
    });
    expect(bindings.registry.resolve('test-provider', 'gpt-5.6-sol')).toMatchObject({
      providerId: 'test-provider',
      modelId: 'gpt-5.6-sol',
      wireModelId: 'gpt-5.6-sol',
      apiMode: 'responses',
    });
    expect(bindings.registry.resolve('test-provider', 'deepseek/v4')).toMatchObject({
      wireModelId: 'deepseek/v4',
      apiMode: 'chat-completions',
    });
    expect(bindings.fallbackProvider.name).toBe('test-provider');
    expect(bindings.defaultModelConfig).not.toHaveProperty('apiKey');
    expect(bindings.defaultModelConfig).not.toHaveProperty('baseURL');
  });

  it('shares only usable local routes and rechecks credentials before inference', async () => {
    const account: ProviderAccountConfig = {
      providerId: 'configured',
      providerType: 'openai-compatible',
      baseUrl: 'https://models.example.test',
      secretRef: 'ai-provider/configured',
      models: [{ modelId: 'logical', wireModelId: 'wire', apiMode: 'chat-completions' }],
    };
    vi.spyOn(externalAPIService, 'getProviderAccounts').mockResolvedValue([
      account,
      { ...account, providerId: 'disabled', enabled: false },
      { ...account, providerId: 'missing', secretRef: 'ai-provider/missing' },
      { ...account, providerId: 'local', secretRef: undefined, baseUrl: 'http://localhost:8080' },
    ]);
    vi.spyOn(externalAPIService, 'getAIConfig').mockResolvedValue({});
    const keys = vi.spyOn(externalAPIService, 'getProviderApiKey').mockImplementation(async id => id === 'configured' ? 'fixture' : '');
    const source = createDesktopModelSource(externalAPIService);
    expect((await source.listAccounts()).map(item => item.providerId)).toEqual(['configured', 'local']);
    const selection = { providerId: 'configured', modelId: 'logical' };
    await expect(source.resolveLocal(selection)).resolves.toMatchObject({ wireModelId: 'wire' });
    await expect(source.resolveLocal({ ...selection, ownerPeerId: 'other' })).rejects.toThrow('device_model_not_local');
    keys.mockResolvedValue('');
    await expect(source.resolveLocal(selection)).rejects.toThrow();
  });

  it('returns an empty registry when every configured provider is disabled', async () => {
    vi.spyOn(externalAPIService, 'getProviderAccounts').mockResolvedValue([{
      providerId: 'disabled-provider',
      providerType: 'openai-compatible',
      enabled: false,
      models: [{ modelId: 'hidden-model', wireModelId: 'hidden-model', apiMode: 'chat-completions' }],
    }]);
    vi.spyOn(externalAPIService, 'getAIConfig').mockResolvedValue({});

    const bindings = await createDesktopModelBindings(externalAPIService);

    expect(bindings.registry.list()).toEqual([]);
    expect(bindings.defaultModelConfig).toBeUndefined();
    expect(bindings.fallbackProvider.name).toBe('desktop-unconfigured');
    expect(bindings.fallbackProvider).toSatisfy((provider: ILLMProvider) => typeof provider.chat === 'function');
  });

  it('uses the title model and preserves user-specified context limits over the catalog', async () => {
    vi.spyOn(externalAPIService, 'getProviderAccounts').mockResolvedValue([{
      providerId: 'test-provider',
      providerType: 'openai-compatible',
      secretRef: 'ai-provider/test-provider',
      models: [{ modelId: 'small', wireModelId: 'vendor/small', apiMode: 'chat-completions', limit: { context: 258_000 } }],
      catalogProvider: {
        id: 'test-provider',
        name: 'Fixture',
        env: [],
        models: [{ id: 'vendor/small', name: 'Small', attachment: false, reasoning: false, toolCall: false, limit: { context: 262_144, output: 8192 } }],
      },
    }]);
    vi.spyOn(externalAPIService, 'getAIConfig').mockResolvedValue({ free: { providerId: 'test-provider', modelId: 'small' } });
    await expect(resolveDesktopSmallModelRoute(externalAPIService)).resolves.toMatchObject({
      modelId: 'small',
      wireModelId: 'vendor/small',
      limit: { context: 258_000, output: 8192 },
    });
  });

  it('keeps a paired default on a host without accounts and never substitutes a local title model', async () => {
    const remote = { providerId: 'shared', modelId: 'small', ownerPeerId: 'sender' };
    vi.spyOn(externalAPIService, 'getProviderAccounts').mockResolvedValue([]);
    vi.spyOn(externalAPIService, 'getAIConfig').mockResolvedValue({ default: remote, free: remote });
    await expect(createDesktopModelBindings(externalAPIService)).resolves.toMatchObject({ defaultModelConfig: remote });
    await expect(resolveDesktopSmallModelRoute(externalAPIService)).rejects.toThrow('peer_model_route_unavailable');
  });

  it('uses the configured default only if there is no title model', async () => {
    const providerId = 'test-provider';
    vi.spyOn(externalAPIService, 'getProviderAccounts').mockResolvedValue([{
      providerId,
      providerType: 'openai-compatible',
      secretRef: 'ai-provider/test-provider',
      models: [
        { modelId: 'normal', wireModelId: 'vendor/normal', apiMode: 'chat-completions' },
        { modelId: 'small', wireModelId: 'vendor/small', apiMode: 'chat-completions' },
      ],
    }]);
    const defaultModel = { providerId, modelId: 'normal' };
    vi.spyOn(externalAPIService, 'getAIConfig')
      .mockResolvedValueOnce({ default: defaultModel })
      .mockResolvedValueOnce({ default: defaultModel, free: { providerId, modelId: 'small' } })
      .mockResolvedValueOnce({});
    await expect(resolveDesktopSmallModelRoute(externalAPIService)).resolves.toMatchObject({ wireModelId: 'vendor/normal' });
    await expect(resolveDesktopSmallModelRoute(externalAPIService)).resolves.toMatchObject({ wireModelId: 'vendor/small' });
    await expect(resolveDesktopSmallModelRoute(externalAPIService)).rejects.toThrow('workflow_title_model_unconfigured');
  });

  it('does not register a remote provider without a credential and drops its default binding', async () => {
    vi.spyOn(externalAPIService, 'getProviderAccounts').mockResolvedValue([{
      providerId: 'keyless-remote',
      providerType: 'openai-compatible',
      baseUrl: 'https://models.example.test',
      enabled: true,
      models: [{ modelId: 'model', wireModelId: 'model', apiMode: 'chat-completions' }],
    }]);
    vi.spyOn(externalAPIService, 'getAIConfig').mockResolvedValue({
      default: { providerId: 'keyless-remote', modelId: 'model' },
    });

    const bindings = await createDesktopModelBindings(externalAPIService);

    expect(bindings.registry.list()).toEqual([]);
    expect(bindings.defaultModelConfig).toBeUndefined();
    expect(bindings.fallbackProvider.name).toBe('desktop-unconfigured');
  });
});
