import StorageIcon from '@mui/icons-material/Storage';
import { z } from 'zod';
import type { ISectionDefinition } from './types';

const agentMessageFormatSchema = z.enum(['wikitext', 'markdown']);
const agentSelectorStyleSchema = z.enum(['dropdowns', 'rings']);

export const agentMessageFormatItem = {
  type: 'preference-enum',
  key: 'agentMessageFormat',
  titleKey: 'Preference.AgentMessageFormat',
  descriptionKey: 'Preference.AgentMessageFormatDescription',
  ns: 'agent',
  enumValues: agentMessageFormatSchema.options,
  enumNames: ['Preference.FormatWikiText', 'Preference.FormatMarkdown'],
  zod: agentMessageFormatSchema,
} satisfies ISectionDefinition['items'][number];

export const agentSelectorStyleItem = {
  type: 'preference-enum',
  key: 'agentSelectorStyle',
  titleKey: 'Preference.AgentSelectorStyle',
  descriptionKey: 'Preference.AgentSelectorStyleDescription',
  ns: 'agent',
  enumValues: agentSelectorStyleSchema.options,
  enumNames: ['Preference.SelectorDropdowns', 'Preference.SelectorRings'],
  zod: agentSelectorStyleSchema,
} satisfies ISectionDefinition['items'][number];

export const aiAgentSection: ISectionDefinition = {
  id: 'aiAgent',
  titleKey: 'Preference.AIAgent',
  ns: 'agent',
  Icon: StorageIcon,
  items: [
    agentMessageFormatItem,
    agentSelectorStyleItem,
    {
      type: 'custom',
      componentId: 'aiAgent.workflows',
      titleKey: 'Workflow.Title',
      descriptionKey: 'Workflow.Description',
      ns: 'agent',
    },
    {
      type: 'custom',
      componentId: 'aiAgent.defaultConversation',
      titleKey: 'Preference.DefaultConversation',
      descriptionKey: 'Preference.DefaultConversationDescription',
      ns: 'agent',
    },
    {
      type: 'preference-number',
      key: 'agentInboxPreviewChars',
      titleKey: 'Preference.AgentInboxPreviewChars',
      descriptionKey: 'Preference.AgentInboxPreviewCharsDescription',
      ns: 'agent',
      needsRestart: true,
      zod: z.number().int().min(1).max(1000),
    },
    {
      type: 'action',
      titleKey: 'Preference.AIAgentManage',
      descriptionKey: 'Preference.AIAgentManageDescription',
      ns: 'agent',
      handler: 'aiAgent.manage',
    },
    { type: 'divider' },
    // Informational/complex items rendered by CustomSectionComponent; listed here for searchability
    {
      type: 'custom',
      componentId: 'aiAgent.description',
      titleKey: 'Preference.AIAgentDescription',
      descriptionKey: 'Preference.AIAgentDescriptionDetail',
      ns: 'agent',
    },
    {
      type: 'custom',
      componentId: 'aiAgent.openDatabase',
      titleKey: 'Preference.OpenDatabaseFolder',
      ns: 'agent',
    },
    {
      type: 'custom',
      componentId: 'aiAgent.deleteDatabase',
      titleKey: 'Preference.DeleteAgentDatabase',
      descriptionKey: 'Preference.AgentDatabaseDescription',
      ns: 'agent',
    },
  ],
};
