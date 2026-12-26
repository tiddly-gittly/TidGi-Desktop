import type { PromptEditorLabels } from '@memeloop/react-ui/web';
import type { TFunction } from 'i18next';

export function getPromptEditorLabels(t: TFunction<'agent'>): PromptEditorLabels {
  return {
    tree: {
      prompts: t('Prompt.Prompt'),
      roleTitle: t('PromptConfig.Role'),
      role: role => t(`Prompt.Role.${role}`),
      addPrompt: t('PromptConfig.AddPrompt'),
      addGroup: t('PromptConfig.AddGroup'),
      group: t('PromptConfig.Group'),
      insertAfter: t('PromptConfig.InsertAfter'),
      moveUp: t('PromptConfig.MoveUp'),
      moveDown: t('PromptConfig.MoveDown'),
      enable: t('PromptConfig.Enable'),
      disable: t('PromptConfig.Disable'),
      remove: t('PromptConfig.DeleteSubtree'),
      caption: t('PromptConfig.Caption'),
      text: t('PromptConfig.Text'),
      inline: t('PromptConfig.Inline'),
    },
    tagsPlaceholder: t('PromptConfig.Tags.Placeholder'),
    tagsHelperText: t('PromptConfig.Tags.HelperText'),
    noneOption: t('PromptConfig.NoneOption'),
    configurationSections: t('PromptConfig.ConfigurationSections'),
    arrayItem: (title, index) => title ? `${title} ${index + 1}` : t('PromptConfig.ItemIndex', { index: index + 1 }),
    expandArrayItem: t('PromptConfig.Expand'),
    collapseArrayItem: t('PromptConfig.Collapse'),
  };
}
