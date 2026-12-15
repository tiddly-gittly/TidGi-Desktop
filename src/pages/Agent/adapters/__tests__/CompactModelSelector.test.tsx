import type { ScopedAIConfigManagementResult } from '@/windows/Preferences/sections/ExternalAPI/useAIConfigManagement';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ProviderAccountConfig } from 'memeloop';
import React from 'react';
import { describe, expect, it, vi } from 'vitest';
import { CompactModelSelector } from '../components/CompactModelSelector';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
const accounts: ProviderAccountConfig[] = ['personal', 'work'].map(providerId => ({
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
    config: { providerId: 'personal', modelId: 'logical-model' },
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
    const config = management({ accounts: [account], config: { providerId: account.providerId, modelId } });
    render(<CompactModelSelector configManagement={config} />);
    expect(input()).toHaveValue('gpt-6.3-astra');
    expect(screen.getByTestId('model-selector-button')).toHaveAttribute('title', `模因循环开发词元中心 - ${modelId}`);
    fireEvent.change(input(), { target: { value: 'lindongwu11/' } });
    expect(await screen.findByRole('option')).toHaveTextContent(modelId);
  });

  it('renders a single small outlined combobox with the catalog display name', () => {
    render(<CompactModelSelector configManagement={management()} />);
    expect(screen.getAllByRole('combobox')).toHaveLength(1);
    expect(input()).toHaveValue('Reasoning model');
    expect(screen.getByTestId('model-selector-button')).toHaveAttribute('title', 'Friendly provider - Reasoning model');
    expect(input().closest('.MuiOutlinedInput-root')).not.toBeNull();
    expect(screen.queryByTestId('model-selector-dropdown')).toBeNull();
  });

  it.each(['work', 'vendor/reasoning-v3', 'Friendly provider', 'Reasoning'])('searches account, provider and actual service model names (%s)', async query => {
    render(<CompactModelSelector configManagement={management()} />);
    fireEvent.focus(input());
    fireEvent.change(input(), { target: { value: query } });
    const option = await screen.findByTestId('model-selector-option-work-logical-model');
    expect(option).toHaveTextContent('Friendly provider - Reasoning model');
    expect(option).toHaveTextContent('work · vendor/reasoning-v3');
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
      expect(config.handleModelChange).toHaveBeenCalledWith({ providerId: 'work', modelId: 'logical-model' });
    });
  });

  it('keeps an unknown old model visible without silently changing it', async () => {
    const config = management({ config: { providerId: 'removed-account', modelId: 'old-model' } });
    render(<CompactModelSelector configManagement={config} />);
    expect(input()).toHaveValue('old-model');
    expect(config.handleModelChange).not.toHaveBeenCalled();
    fireEvent.focus(input());
    fireEvent.change(input(), { target: { value: 'old' } });
    expect(await screen.findByTestId('model-selector-option-removed-account-old-model')).toHaveAttribute('aria-disabled', 'true');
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
});
