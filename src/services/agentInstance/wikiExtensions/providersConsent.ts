import { i18n } from '@services/libs/i18n';
import { dialog, type MessageBoxOptions } from 'electron';
import type { ProviderModelRoute } from 'memeloop';

interface WikiProviderReview {
  workspaceId: string;
  workspaceName: string;
  name: string;
  plugin: string;
  endpoint: string;
  module?: { moduleTitle: string; providerId: string };
  models: readonly ProviderModelRoute[];
  accounts: string[];
  current?: string;
}

export const wikiProviderDialog = {
  show: (options: MessageBoxOptions) => dialog.showMessageBox(options),
};

const display = (value: string) => value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ');

/** Only the local native dialog can choose an account. No key or secret reference enters its options. */
export async function chooseWikiProviderAccount(review: WikiProviderReview): Promise<string | null | undefined> {
  const { accounts, current, models } = review;
  const summary = [
    `${i18n.t('agent:Wizard.WikiProvider.Workspace')}: ${display(review.workspaceName || review.workspaceId)} (${display(review.workspaceId)})`,
    `${i18n.t('agent:Wizard.WikiProvider.Provider')}: ${display(review.name)}`,
    `${i18n.t('agent:Wizard.WikiProvider.Plugin')}: ${display(review.plugin)}`,
    `${i18n.t('agent:Wizard.WikiProvider.Endpoint')}: ${review.endpoint}`,
    review.module && [
      i18n.t('agent:Wizard.WikiProvider.ModuleWarning'),
      display(review.module.moduleTitle),
      review.module.providerId,
    ].join('\n'),
    current && `${i18n.t('agent:Wizard.WikiProvider.Current')}: ${display(current)}`,
    !accounts.length && i18n.t('agent:Wizard.WikiProvider.NoMatch'),
  ].filter(Boolean).join('\n');
  const modelPageSize = 5;
  const accountPageSize = 3;
  let modelStart = 0;
  let accountStart = 0;
  for (;;) {
    const routes = models.slice(modelStart, modelStart + modelPageSize);
    const moreModels = modelStart + routes.length < models.length;
    const detail = [
      summary,
      `${i18n.t('agent:Wizard.WikiProvider.Models')} (${modelStart + 1}–${modelStart + routes.length}/${models.length}):`,
      ...routes.map(route => `${display(route.modelId)} → ${display(route.wireModelId)} (${route.apiMode})`),
    ].join('\n');
    // No approval button until the whole binding (including wire IDs) has been shown.
    const page = moreModels ? [] : accounts.slice(accountStart, accountStart + accountPageSize);
    const buttons = [i18n.t('Cancel')];
    const revoke = current ? buttons.push(i18n.t('agent:Wizard.WikiProvider.Revoke')) - 1 : undefined;
    const previous = modelStart || accountStart ? buttons.push(i18n.t('agent:Prompt.PreviousPage')) - 1 : undefined;
    const first = buttons.length;
    for (const account of page) buttons.push(`${i18n.t('agent:Wizard.WikiProvider.Authorize')}: ${display(account)}`);
    const next = moreModels
      ? buttons.push(i18n.t('agent:Prompt.NextPage')) - 1
      : accountStart + accountPageSize < accounts.length
      ? buttons.push(i18n.t('agent:Wizard.WikiProvider.Next')) - 1
      : undefined;
    const { response } = await wikiProviderDialog.show({
      type: 'warning',
      title: i18n.t('agent:Wizard.WikiProvider.Title'),
      message: i18n.t('agent:Wizard.WikiProvider.Warning'),
      detail,
      buttons,
      defaultId: 0,
      cancelId: 0,
      noLink: true,
    });
    if (response === revoke) return null;
    if (response === previous) {
      if (accountStart) accountStart -= accountPageSize;
      else modelStart -= modelPageSize;
    } else if (response === next) {
      if (moreModels) modelStart += modelPageSize;
      else accountStart += accountPageSize;
    } else return page[response - first];
  }
}
