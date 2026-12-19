import DevicesOutlinedIcon from '@mui/icons-material/DevicesOutlined';
import type { ISectionDefinition } from './types';

export const devicesSection: ISectionDefinition = {
  id: 'devices',
  titleKey: 'Preference.DevicesAndSharing',
  Icon: DevicesOutlinedIcon,
  items: [{
    type: 'custom',
    titleKey: 'Preference.DeviceNetwork',
    descriptionKey: 'Preference.DeviceNetworkDescription',
    componentId: 'devices.pairing',
  }],
};
