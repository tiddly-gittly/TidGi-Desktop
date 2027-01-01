import { type ScopedAIConfigManagementResult, useAIConfigManagement } from '@/windows/Preferences/sections/ExternalAPI/useAIConfigManagement';
import { SelectorRings } from '@memeloop/react-ui/agent';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { type AgentModelConfig, assertCanonicalConversationEventDraft, type Device, type ProviderAccountConfig } from 'memeloop';
import type { SharedModelAccount } from 'memeloop/device-network';
import React from 'react';
import { BehaviorSubject } from 'rxjs';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { CompactModelSelector } from '../components/CompactModelSelector';
import { useConversationModelParameters } from '../components/useConversationModelParameters';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }) }));
const accounts: SharedModelAccount[] = ['personal', 'work'].map(providerId => ({
  ownerPeerId: 'mac',
  ownerDisplayName: 'Mac',
  providerId,
  providerType: 'openai',
  models: [{ modelId: 'logical-model', wireModelId: 'vendor/reasoning-v3', apiMode: 'responses' }],
  catalogProvider: {
    id: 'catalog',
    name: 'Friendly provider',
    env: [],
    models: [{ id: 'vendor/reasoning-v3', name: 'Reasoning model', attachment: false, reasoning: true, toolCall: true }],
  },
}));
function management(overrides: Partial<ScopedAIConfigManagementResult> = {}): ScopedAIConfigManagementResult {
  return {
    accounts,
    config: { ownerPeerId: 'mac', providerId: 'personal', modelId: 'logical-model' },
    refreshSharedAccounts: vi.fn(),
    directoryLoading: false,
    loading: false,
    saving: false,
    setAccounts: vi.fn(),
    handleModelChange: vi.fn().mockResolvedValue(undefined),
    handleParametersChange: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  };
}
function input() {
  return screen.getByRole('combobox', { name: 'ModelSelector.SelectModel' });
}

describe('CompactModelSelector outlined input', () => {
  beforeAll(() => {
    // The global Algolia mock disables event delegation on MUI's portal container.
    const { addEventListener, removeEventListener } = document.body;
    document.body.addEventListener = HTMLElement.prototype.addEventListener;
    document.body.removeEventListener = HTMLElement.prototype.removeEventListener;
    return () => {
      Object.assign(document.body, { addEventListener, removeEventListener });
    };
  });

  it.each([true, false])('shortens a qualified model ID while retaining the searchable path (catalog: %s)', async withCatalog => {
    const modelId = 'lindongwu11/gpt-6.3-astra';
    const account = {
      ...accounts[0],
      models: [{ ...accounts[0].models[0], modelId, wireModelId: modelId }],
      catalogProvider: {
        ...accounts[0].catalogProvider!,
        name: '模因循环开发词元中心',
        models: withCatalog ? [{ ...accounts[0].catalogProvider!.models[0], id: modelId, name: modelId }] : [],
      },
    };
    const config = management({ accounts: [account], config: { ownerPeerId: 'mac', providerId: account.providerId, modelId } });
    render(<CompactModelSelector configManagement={config} />);
    expect(input()).toHaveValue('gpt-6.3-astra');
    expect(screen.getByTestId('model-selector-button')).toHaveAttribute('title', `模因循环开发词元中心 - ${modelId} · Mac`);
    fireEvent.change(input(), { target: { value: 'lindongwu11/' } });
    const option = await screen.findByRole('option');
    expect(option).toHaveTextContent('gpt-6.3-astra');
    expect(option).not.toHaveTextContent(modelId);
  });

  it('renders a single small outlined combobox with the catalog display name', () => {
    render(<CompactModelSelector configManagement={management()} />);
    expect(screen.getAllByRole('combobox')).toHaveLength(1);
    expect(input()).toHaveValue('Reasoning model');
    expect(screen.getByTestId('model-selector-button')).toHaveAttribute('title', 'Friendly provider - Reasoning model · Mac');
    expect(input().closest('.MuiOutlinedInput-root')).not.toBeNull();
    expect(screen.queryByTestId('model-selector-dropdown')).toBeNull();
  });

  it.each(['work', 'vendor/reasoning-v3', 'Friendly provider', 'Reasoning'])('searches account, provider and actual service model names (%s)', async query => {
    render(<CompactModelSelector configManagement={management()} />);
    fireEvent.focus(input());
    fireEvent.change(input(), { target: { value: query } });
    const option = await screen.findByTestId('model-selector-option-work-logical-model');
    expect(option).toHaveTextContent('Friendly provider - Reasoning model');
    expect(option).toHaveTextContent('Mac · work');
    expect(option).not.toHaveTextContent('vendor/reasoning-v3');
  });

  it('distinguishes same-named accounts and persists their canonical IDs', async () => {
    const config = management();
    render(<CompactModelSelector configManagement={config} />);
    const user = userEvent.setup();
    await user.click(input());
    await user.clear(input());
    await user.type(input(), 'Reasoning model');
    expect(await screen.findAllByRole('option')).toHaveLength(2);
    await user.keyboard('{ArrowDown}{Enter}');
    await waitFor(() => {
      expect(config.handleModelChange).toHaveBeenCalledWith({ ownerPeerId: 'mac', providerId: 'work', modelId: 'logical-model' });
    });
  });

  it.each(['mouse', 'keyboard'])('selects another device with identical provider and model IDs by %s', async method => {
    const windows = { ...accounts[0], ownerPeerId: 'win', ownerDisplayName: 'Windows' };
    const config = management({ accounts: [accounts[0], windows] });
    const view = render(<CompactModelSelector configManagement={config} />);
    const user = userEvent.setup();
    await user.click(input());
    await user.clear(input());
    await user.type(input(), 'Windows');
    view.rerender(<CompactModelSelector configManagement={{ ...config, accounts: [accounts[0], { ...windows }] }} />);
    expect(input()).toHaveValue('Windows');
    const option = await screen.findByRole('option');
    expect(option).toHaveTextContent('Windows');
    expect(option).not.toHaveTextContent('personal');
    expect(option).toHaveAttribute('aria-selected', 'false');
    if (method === 'mouse') await user.click(option);
    else await user.keyboard('{Enter}');
    expect(config.handleModelChange).toHaveBeenCalledWith({ ownerPeerId: 'win', providerId: 'personal', modelId: 'logical-model' });
  });

  it('restores the reasoning arc before opening and updates the model owner alias without rediscovery', async () => {
    const previous = window.service.agentInstance;
    const config = management().config;
    const provider = accounts[0].catalogProvider!;
    const remote: SharedModelAccount = {
      ...accounts[0],
      catalogProvider: { ...provider, models: [{ ...provider.models[0], reasoningEfforts: ['high'] }] },
    };
    const device: Device = {
      peerId: 'mac',
      displayName: 'Studio',
      platform: 'desktop',
      trusted: true,
      trustMode: 'local-pairing',
      reachability: { state: 'online', paths: [] },
      capabilities: { tools: [], mcpServers: [], hasWiki: false, imChannels: [], wikis: [] },
    };
    const previousList = window.service.deviceNetwork.listSharedModelAccounts;
    const list = vi.fn().mockResolvedValueOnce([]).mockResolvedValue([remote]);
    Object.assign(window.service.deviceNetwork, { listSharedModelAccounts: list });
    Object.assign(window.service, { agentInstance: { getAgentMetadata: async () => ({ modelConfig: config }) } });
    function Ring({ devices }: { devices: Device[] }) {
      const model = useAIConfigManagement({ agentId: 'chat', agentDefId: 'def', devices });
      const parameters = useConversationModelParameters(model, false);
      return (
        <SelectorRings>
          <CompactModelSelector configManagement={model} />
          {parameters.selectors}
        </SelectorRings>
      );
    }
    try {
      const view = render(<Ring devices={[]} />);
      const summary = screen.getByTestId('model-selector-button-value');
      await screen.findByText('logical-model');
      expect(summary).not.toHaveAttribute('title', 'agent.run.error.modelNotFound');
      view.rerender(<Ring devices={[device]} />);
      await screen.findByTestId('conversation-reasoning-effort-value');
      expect(summary).toHaveAttribute('title', 'Friendly provider - Reasoning model · Studio');
      view.rerender(<Ring devices={[{ ...device, displayName: 'Work Mac', lastSeen: 10 }]} />);
      expect(summary).toHaveAttribute('title', 'Friendly provider - Reasoning model · Work Mac');
      expect(list).toHaveBeenCalledTimes(2);
      fireEvent.click(screen.getByTestId('agent-selector-trigger'));
      expect(screen.getByTestId('conversation-reasoning-effort-wheel')).toBeVisible();
      expect(input()).toHaveAttribute('aria-invalid', 'false');
      fireEvent.change(input(), { target: { value: 'Work Mac' } });
      expect(await screen.findByTestId('model-selector-listbox')).toHaveTextContent('Work Mac');
    } finally {
      Object.assign(window.service.deviceNetwork, { listSharedModelAccounts: previousList });
      Object.assign(window.service, { agentInstance: previous });
    }
  });

  it('keeps an unknown old model visible without silently changing it', async () => {
    const config = management({ config: { ownerPeerId: 'offline-peer-id', providerId: 'removed-account', modelId: 'old-model' } });
    render(<CompactModelSelector configManagement={config} />);
    expect(input()).toHaveValue('old-model');
    expect(screen.getByTestId('model-selector-button')).toHaveAttribute('title', 'agent.run.error.modelNotFound');
    expect(input()).toHaveAttribute('aria-invalid', 'true');
    expect(config.handleModelChange).not.toHaveBeenCalled();
    fireEvent.focus(input());
    fireEvent.change(input(), { target: { value: 'old' } });
    const missing = await screen.findByTestId('model-selector-option-removed-account-old-model');
    expect(missing).toHaveAttribute('aria-disabled', 'true');
    expect(missing).toHaveTextContent('translation:Unknown');
    expect(missing).not.toHaveTextContent('offline-peer-id');
  });

  it('keeps a newly added model selected in the ring after replacing a missing model without parameters', async () => {
    const providers = new BehaviorSubject<ProviderAccountConfig[]>([]);
    const previous = window.service.agentInstance;
    const previousAccounts = window.observables.externalAPI.providerAccounts$;
    let saved: AgentModelConfig = { providerId: 'missing', modelId: 'gpt-6.1-luna' };
    const updateAgent = vi.fn(async (conversationId: string, { modelConfig }: { modelConfig: AgentModelConfig }) => {
      assertCanonicalConversationEventDraft({
        kind: 'metadataPatch',
        eventId: 'model-change',
        conversationId,
        originNodeId: 'test-peer-id',
        timestamp: 1,
        patch: { instanceDelta: { modelConfig } },
      });
      saved = modelConfig;
    });
    Object.assign(window.service, { agentInstance: { getAgentMetadata: async () => ({ agentDefId: 'def', modelConfig: saved }), updateAgent } });
    Object.assign(window.observables.externalAPI, { providerAccounts$: providers });
    function Ring() {
      const management = useAIConfigManagement({ agentId: 'chat', agentDefId: 'def' });
      return (
        <SelectorRings>
          <CompactModelSelector configManagement={management} />
        </SelectorRings>
      );
    }
    try {
      const user = userEvent.setup();
      const view = render(<Ring />);
      await screen.findByText('gpt-6.1-luna');
      act(() => {
        providers.next([{
          providerId: 'new-account',
          providerType: 'openai',
          secretRef: 'ai-provider/new-account',
          models: [{ modelId: 'GLM', wireModelId: 'glm', apiMode: 'chat-completions' }],
        }]);
      });
      await user.click(screen.getByTestId('agent-selector-trigger'));
      await user.type(input(), 'GLM');
      await user.click(within(await screen.findByTestId('model-selector-listbox')).getByRole('option'));
      expect(updateAgent).toHaveBeenCalledOnce();
      expect(saved).toStrictEqual({ ownerPeerId: 'test-peer-id', providerId: 'new-account', modelId: 'GLM' });
      view.unmount();
      render(<Ring />);
      await screen.findByText('GLM');
    } finally {
      Object.assign(window.service, { agentInstance: previous });
      Object.assign(window.observables.externalAPI, { providerAccounts$: previousAccounts });
    }
  });

  it('does not offer disabled accounts and blocks changes while saving', async () => {
    const config = management({ config: null, accounts: [accounts[0], { ...accounts[1], enabled: false }] });
    const view = render(<CompactModelSelector configManagement={config} />);
    fireEvent.focus(input());
    fireEvent.change(input(), { target: { value: 'Reasoning' } });
    expect(await screen.findAllByRole('option')).toHaveLength(1);
    view.rerender(<CompactModelSelector configManagement={{ ...config, saving: true }} />);
    expect(input()).toBeDisabled();
  });

  it('refreshes and searches the full model directory from the ring without losing a query', async () => {
    const user = userEvent.setup();
    const config = management();
    const renderRing = (data: ScopedAIConfigManagementResult) => (
      <SelectorRings>
        <CompactModelSelector configManagement={data} />
      </SelectorRings>
    );
    const view = render(renderRing(config));
    await user.click(screen.getByTestId('agent-selector-trigger'));
    expect(config.refreshSharedAccounts).toHaveBeenCalledOnce();
    await user.type(input(), 'work');
    view.rerender(renderRing({ ...config, accounts: accounts.map(account => ({ ...account })) }));
    expect(input()).toHaveValue('work');
    const suggestions = within(await screen.findByTestId('model-selector-listbox'));
    expect(suggestions.getByRole('option')).toHaveTextContent('Mac · work');
    await user.keyboard('{Enter}');
    expect(config.handleModelChange).toHaveBeenCalledExactlyOnceWith({ ownerPeerId: 'mac', providerId: 'work', modelId: 'logical-model' });
  });
});
