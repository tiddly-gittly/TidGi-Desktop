import { ComposerSelector as SharedComposerSelector, type ComposerSelectorProps } from '@memeloop/react-ui/agent';
import { useTranslation } from 'react-i18next';

/** Keep the shared combobox and wheel on Desktop's active locale. */
export function ComposerSelector<Option>(props: Omit<ComposerSelectorProps<Option>, 'labels'>) {
  const { t } = useTranslation('agent');
  return (
    <SharedComposerSelector<Option>
      {...props}
      labels={{
        noOptions: t('Agent.Attachment.NoOptions'),
        loading: t('translation:Loading'),
        open: t('translation:Open'),
        close: t('ContextMenu.Close'),
        clear: t('translation:KeyboardShortcut.Clear'),
      }}
    />
  );
}
