import TuneIcon from '@mui/icons-material/Tune';
import type { ModelAssignments } from 'memeloop';
import type { ISectionDefinition } from './types';

export const defaultModelFields = [
  { key: 'default', title: 'DefaultAIModelSelection', testId: 'default-model-selector' },
  { key: 'embedding', title: 'DefaultEmbeddingModelSelection', testId: 'embedding-model-selector' },
  { key: 'speech', title: 'DefaultSpeechModelSelection', testId: 'speech-model-selector' },
  { key: 'imageGeneration', title: 'DefaultImageGenerationModelSelection', testId: 'image-generation-model-selector' },
  { key: 'transcriptions', title: 'DefaultTranscriptionsModelSelection', testId: 'transcriptions-model-selector' },
  { key: 'free', title: 'DefaultFreeModelSelection', testId: 'free-model-selector' },
] as const satisfies ReadonlyArray<{ key: keyof ModelAssignments; title: string; testId: string }>;

export const defaultModelsSection: ISectionDefinition = {
  id: 'defaultModels',
  titleKey: 'Preference.DefaultModels',
  ns: 'agent',
  Icon: TuneIcon,
  items: [
    ...defaultModelFields.map(({ key, title }) => ({
      type: 'custom' as const,
      componentId: 'defaultModels.' + key,
      titleKey: 'Preference.' + title,
      descriptionKey: 'Preference.' + title + 'Description',
      ns: 'agent',
    })),
    {
      type: 'custom',
      componentId: 'defaultModels.modelParameters',
      titleKey: 'Preference.ModelParameters',
      descriptionKey: 'Preference.ModelParametersDescription',
      ns: 'agent',
    },
  ],
};
