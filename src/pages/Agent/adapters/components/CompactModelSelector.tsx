// Downward-expanding model picker with name preview, placed in the bottom toolbar.
// Uses MUI Popper so the menu automatically flips when bottom space is insufficient.

import type { ScopedAIConfigManagementResult } from '@/windows/Preferences/sections/ExternalAPI/useAIConfigManagement';
import ArrowDropDownIcon from '@mui/icons-material/ArrowDropDown';
import SwitchCameraIcon from '@mui/icons-material/SwitchCamera';
import { Autocomplete, Box, ButtonBase, ClickAwayListener, Paper, Popper, TextField, Typography } from '@mui/material';
import { styled } from '@mui/material/styles';
import type { AgentModelConfig, ProviderAccountConfig, ProviderModelRoute } from 'memeloop';
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

const SwitcherButton = styled(ButtonBase)(({ theme }) => ({
  display: 'flex',
  alignItems: 'center',
  gap: 4,
  padding: '2px 10px 2px 6px',
  borderRadius: 12,
  '&.Mui-disabled': { opacity: 0.5 },
  backgroundColor: theme.palette.action.hover,
  transition: 'background-color 0.15s',
  whiteSpace: 'nowrap',
  '&:not(.Mui-disabled):hover, &.Mui-focusVisible': { backgroundColor: theme.palette.action.selected },
}));

const DropdownPaper = styled(Paper)(({ theme }) => ({
  minWidth: 320,
  maxWidth: 480,
  borderRadius: 8,
  boxShadow: theme.shadows[8],
  padding: theme.spacing(1),
}));

interface ModelSelectorProps {
  configManagement: ScopedAIConfigManagementResult;
  disabled?: boolean;
}

interface ModelOption {
  /** Canonical value persisted unchanged when this option is selected. */
  value: AgentModelConfig;
  account: ProviderAccountConfig;
  route: ProviderModelRoute;
}

function modelDisplayName(option: ModelOption): string {
  const providerName = option.account.catalogProvider?.name ?? option.account.providerId;
  const modelName = catalogModel(option.account, option.route.modelId)?.name ?? option.route.modelId;
  return `${providerName} - ${modelName}`;
}

export function catalogModel(account: ProviderAccountConfig | undefined, modelId: string | undefined) {
  const route = account?.models.find(route => route.modelId === modelId);
  return account?.catalogProvider?.models.find(model => model.id === modelId) ??
    account?.catalogProvider?.models.find(model => model.id === route?.wireModelId);
}

export const CompactModelSelector: React.FC<ModelSelectorProps> = ({ configManagement, disabled }) => {
  const { t } = useTranslation('agent');
  const [anchorElement, setAnchorElement] = useState<HTMLElement | null>(null);
  const open = Boolean(anchorElement);
  const searchInputReference = useRef<HTMLInputElement>(null);
  const { accounts, handleModelChange } = configManagement;
  const config = configManagement.config;
  const busy = disabled || configManagement.loading || configManagement.saving;

  const modelOptions: ModelOption[] = [];
  for (const account of accounts) {
    if (account.enabled === false) continue;
    for (const route of account.models) {
      modelOptions.push({
        account,
        route,
        value: {
          providerId: account.providerId,
          modelId: route.modelId,
        },
      });
    }
  }

  const selectedModel = config
    ? modelOptions.find(option => option.value.providerId === config.providerId && option.value.modelId === config.modelId)
    : undefined;

  const displayName = selectedModel
    ? modelDisplayName(selectedModel)
    : (config
      ? `${config.providerId} - ${config.modelId}`
      : t('ModelSelector.NoModelSelected'));

  const handleClick = useCallback((event: React.MouseEvent<HTMLElement>) => {
    if (busy) return;
    setAnchorElement((previous) => (previous ? null : event.currentTarget));
  }, [busy]);

  const handleClose = useCallback(() => {
    setAnchorElement(null);
  }, []);

  const handleSelect = useCallback(
    async (option: ModelOption | null) => {
      if (!option || busy) return;
      if (option.value.providerId !== config?.providerId || option.value.modelId !== config?.modelId) await handleModelChange(option.value);
      handleClose();
    },
    [handleModelChange, handleClose, busy, config?.modelId, config?.providerId],
  );

  useEffect(() => {
    if (!open) return;
    const timer = setTimeout(() => searchInputReference.current?.focus(), 50);
    return () => {
      clearTimeout(timer);
    };
  }, [open]);

  return (
    <>
      <SwitcherButton
        disabled={busy}
        aria-expanded={open}
        aria-haspopup='listbox'
        onClick={handleClick}
        data-testid='model-selector-button'
        title={displayName}
      >
        <SwitchCameraIcon sx={{ fontSize: 16 }} />
        <Typography variant='caption' sx={{ fontWeight: 500, lineHeight: 1.4 }}>
          {displayName}
        </Typography>
        <ArrowDropDownIcon sx={{ fontSize: 16, transition: 'transform 0.2s', transform: open ? 'rotate(180deg)' : 'none' }} />
      </SwitcherButton>
      <Popper
        open={open}
        anchorEl={anchorElement}
        placement='bottom-start'
        style={{ zIndex: 1500 }}
        modifiers={[
          { name: 'offset', options: { offset: [0, 4] } },
          { name: 'flip', enabled: true },
          { name: 'preventOverflow', enabled: true },
        ]}
      >
        <ClickAwayListener onClickAway={handleClose}>
          <DropdownPaper data-testid='model-selector-dropdown'>
            <Autocomplete<ModelOption>
              noOptionsText={t('Agent.Attachment.NoOptions')}
              openText={t('translation:Open')}
              closeText={t('ContextMenu.Close')}
              open
              autoHighlight
              size='small'
              options={modelOptions}
              getOptionLabel={modelDisplayName}
              value={selectedModel ?? null}
              onChange={(_event, value) => {
                void handleSelect(value).catch(() => undefined);
              }}
              filterOptions={(options, state) => {
                const query = state.inputValue.toLowerCase();
                if (!query) return options;
                return options.filter(option =>
                  [
                    option.account.providerId,
                    option.account.catalogProvider?.name,
                    option.route.modelId,
                    option.route.wireModelId,
                    catalogModel(option.account, option.route.modelId)?.name,
                  ].some(value => value?.toLowerCase().includes(query))
                );
              }}
              isOptionEqualToValue={(option, value) => option.value.providerId === value.value.providerId && option.value.modelId === value.value.modelId}
              renderInput={(parameters) => (
                <TextField
                  {...parameters}
                  inputRef={searchInputReference}
                  placeholder={t('ModelSelector.SelectModel')}
                  autoFocus
                  data-testid='model-selector-search'
                  sx={{ mb: 0.5 }}
                />
              )}
              renderOption={(props, option) => (
                <Box
                  component='li'
                  {...props}
                  key={`${option.value.providerId}-${option.value.modelId}`}
                  data-testid={`model-selector-option-${option.value.providerId}-${option.value.modelId}`}
                  sx={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-start !important', py: 0.5 }}
                >
                  <Typography variant='body2' sx={{ fontWeight: option === selectedModel ? 600 : 400 }}>
                    {modelDisplayName(option)}
                  </Typography>
                  {option.route.wireModelId !== option.route.modelId && (
                    <Typography variant='caption' noWrap sx={{ color: 'text.secondary', maxWidth: '100%' }}>
                      {option.route.wireModelId}
                    </Typography>
                  )}
                </Box>
              )}
              slotProps={{
                paper: { sx: { boxShadow: 'none', border: 'none' } },
                listbox: { sx: { maxHeight: 280 }, 'data-testid': 'model-selector-listbox' } as React.HTMLAttributes<HTMLUListElement>,
              }}
              disablePortal
            />
          </DropdownPaper>
        </ClickAwayListener>
      </Popper>
    </>
  );
};
