import { Alert, List } from '@mui/material';
import type { ICustomSectionProps } from '@services/preferences/definitions/types';
import type { IPossibleWindowMeta, IPreferenceWindowMeta } from '@services/windows/WindowProperties';
import type { ModelCatalogProvider } from 'memeloop';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ListItemVertical, Paper, SectionTitle } from '../../PreferenceComponents';
import { ProviderConfig } from './components/ProviderConfig';
import { useAIConfigManagement } from './useAIConfigManagement';

export function ExternalAPI({ sectionRef }: ICustomSectionProps): React.JSX.Element {
  const { t } = useTranslation('agent');
  const { loading, accounts, setAccounts, error } = useAIConfigManagement();
  const [catalogProviders, setCatalogProviders] = useState<ModelCatalogProvider[]>([]);
  const [catalogLoadFailed, setCatalogLoadFailed] = useState(false);
  const [focusTarget, setFocusTarget] = useState(
    () => (window.meta() as IPossibleWindowMeta<IPreferenceWindowMeta>).preferenceFocus,
  );

  useEffect(() => {
    const handleWindowMetaUpdated = (_event: Electron.IpcRendererEvent, meta: IPossibleWindowMeta<IPreferenceWindowMeta>) => {
      if (meta.preferenceFocus) setFocusTarget(meta.preferenceFocus);
    };
    window.remote.registerWindowMetaUpdated(handleWindowMetaUpdated);
    return () => {
      window.remote.unregisterWindowMetaUpdated(handleWindowMetaUpdated);
    };
  }, []);

  useEffect(() => {
    let active = true;
    const loadCatalog = async () => {
      setCatalogLoadFailed(false);
      try {
        const local = await window.service.externalAPI.getProviderCatalog(false);
        if (active) setCatalogProviders([...local.catalog.providers]);
        const refreshed = await window.service.externalAPI.getProviderCatalog(true);
        if (active) setCatalogProviders([...refreshed.catalog.providers]);
      } catch (error: unknown) {
        if (active) setCatalogLoadFailed(true);
        void window.service.native.log('error', 'Failed to refresh provider catalog', {
          function: 'ExternalAPI.loadCatalog',
          error,
        });
      }
    };
    void loadCatalog();
    return () => {
      active = false;
    };
  }, []);

  return (
    <>
      <SectionTitle ref={sectionRef}>{t('Preference.ExternalAPI')}</SectionTitle>
      {error && <Alert severity='error' sx={{ mb: 2 }}>{t('Preference.FailedToLoadAIConfig')}</Alert>}
      {catalogLoadFailed && <Alert severity='error' sx={{ mb: 2 }}>{t('Preference.FailedToLoadProviderCatalog')}</Alert>}
      <Paper elevation={0}>
        <List dense disablePadding>
          {loading
            ? <ListItemVertical>{t('Loading')}</ListItemVertical>
            : <ProviderConfig accounts={accounts} catalogProviders={catalogProviders} setAccounts={setAccounts} focusTarget={focusTarget} />}
        </List>
      </Paper>
    </>
  );
}
