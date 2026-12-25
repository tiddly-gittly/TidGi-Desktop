import DevicesOutlinedIcon from '@mui/icons-material/DevicesOutlined';
import { attachmentCacheLimitGiBSchema, autoDownloadConversationAttachmentsSchema } from './preferenceSchemas';
import type { ISectionDefinition } from './types';

export const devicesSection: ISectionDefinition = {
  id: 'devices',
  titleKey: 'Preference.DevicesAndSharing',
  Icon: DevicesOutlinedIcon,
  items: [
    {
      type: 'custom',
      titleKey: 'Preference.DeviceNetwork',
      descriptionKey: 'Preference.DeviceNetworkDescription',
      componentId: 'devices.pairing',
    },
    { type: 'divider' },
    {
      type: 'preference-boolean',
      key: 'autoDownloadConversationAttachments',
      titleKey: 'Preference.AutoDownloadConversationAttachments',
      descriptionKey: 'Preference.AutoDownloadConversationAttachmentsDescription',
      zod: autoDownloadConversationAttachmentsSchema,
    },
    {
      type: 'preference-number',
      key: 'attachmentCacheLimitGiB',
      titleKey: 'Preference.AttachmentCacheLimitGiB',
      descriptionKey: 'Preference.AttachmentCacheLimitDescription',
      commitOnBlur: true,
      zod: attachmentCacheLimitGiBSchema,
    },
    {
      type: 'custom',
      componentId: 'devices.clearAttachmentCache',
      titleKey: 'Preference.ClearAttachmentCache',
      descriptionKey: 'Preference.ClearAttachmentCacheDescription',
    },
  ],
};
