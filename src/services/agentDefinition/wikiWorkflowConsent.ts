import { i18n } from '@services/libs/i18n';
import { dialog } from 'electron';
import type { WikiScriptOffering } from './wikiWorkflowSource';

const display = (value: string) => value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ').slice(0, 512);

/** A renderer, including the Wiki itself, can request review but cannot supply a consent result. */
export async function confirmWikiWorkflow({ info, label, origins }: WikiScriptOffering): Promise<boolean> {
  const titles = [...new Set([info.entry, info.title, info.metadataTitle].filter((title): title is string => !!title))];
  const result = await dialog.showMessageBox({
    type: 'warning',
    title: i18n.t('agent:Workflow.Label'),
    message: i18n.t('agent:Workflow.TrustWarning'),
    detail: [
      `Wiki: ${display(info.workspaceName)} (${display(info.workspaceId)})`,
      `${i18n.t('agent:Workflow.Label')}: ${display(label)} · ${info.loopId}`,
      `SHA-256: ${info.digest}`,
      ...titles.map((title, index) => `${display(title)} — ${display(origins[index])}`),
      info.version && `${i18n.t('agent:Workflow.CodeVersion')}: ${display(info.version)}`,
      info.permissions && `${i18n.t('agent:Workflow.DeclaredPermissions')}: ${display(info.permissions)}`,
      info.description && display(info.description),
    ].filter(Boolean).join('\n'),
    buttons: [i18n.t('Cancel'), i18n.t('agent:Workflow.TrustVersion')],
    defaultId: 0,
    cancelId: 0,
    noLink: true,
  });
  return result.response === 1;
}
