import PictureInPictureAltIcon from '@mui/icons-material/PictureInPictureAlt';
import type { ISectionDefinition } from './types';

export const tidgiMiniWindowSection: ISectionDefinition = {
  id: 'tidgiMiniWindow',
  titleKey: 'Menu.TidGiMiniWindow',
  Icon: PictureInPictureAltIcon,
  items: [
    {
      type: 'custom',
      componentId: 'tidgiMiniWindow.mainToggle',
      titleKey: 'Preference.TidgiMiniWindow',
      descriptionKey: 'Preference.TidgiMiniWindowTip',
    },
    {
      type: 'custom',
      componentId: 'tidgiMiniWindow.advancedSettings',
      titleKey: 'Preference.TidgiMiniWindow',
      hidden: [{ type: 'preference', key: 'tidgiMiniWindow', operator: 'falsy' }],
    },
  ],
};
