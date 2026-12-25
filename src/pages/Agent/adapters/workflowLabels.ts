import { defaultWorkflowId } from '@services/agentInstance/workflowSettings';
import type { TFunction } from 'i18next';
import type { WorkflowSendMode } from 'memeloop';

/** Display the workflow name without changing its file, selection key or saved settings. */
export function workflowDisplayName(name: string) {
  return name.replace(/\.mjs$/iu, '') || name;
}

/** External scripts own their labels even when their IDs match a built-in. */
export function desktopSendModes(modes: readonly WorkflowSendMode[] | undefined, workflowId: string | undefined, t: TFunction<'agent'>) {
  if (workflowId && workflowId !== defaultWorkflowId) return modes;
  return modes?.map(mode => {
    // Older remote hosts do not identify the script. Only translate known label pairs.
    switch (mode.id) {
      case 'supplement':
        if (workflowId || mode.label === 'Supplement this turn') return { ...mode, label: t('Workflow.Supplement'), description: t('Workflow.SupplementHint') };
        break;
      case 'queue':
        if (workflowId || mode.label === 'Queue for next turn') return { ...mode, label: t('Workflow.Queue'), description: t('Workflow.QueueHint') };
        break;
      case 'interrupt':
        if (workflowId || mode.label === 'Interrupt and send') return { ...mode, label: t('Workflow.Interrupt'), description: t('Workflow.InterruptHint') };
        break;
      case 'compactFirst':
        if (workflowId || mode.label === 'Compact before sending') return { ...mode, label: t('Workflow.CompactFirst'), description: t('Workflow.CompactFirstHint') };
        break;
    }
    return mode;
  });
}
