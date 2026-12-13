import { isEqual } from 'lodash';
import type { AgentFrameworkConfig } from 'memeloop';

/** Form initialization materializes enabled=true; omission has the same execution semantics. */
export function arePromptConfigsEquivalent(left: AgentFrameworkConfig | undefined, right: AgentFrameworkConfig | undefined): boolean {
  const normalize = (config: AgentFrameworkConfig | undefined) =>
    config == null ? config : {
      ...config,
      prompts: config.prompts?.map(entry => {
        const normalized = { ...entry };
        if (normalized.enabled === true) delete normalized.enabled;
        return normalized;
      }),
      plugins: config.plugins?.map(entry => {
        const normalized = { ...entry };
        if (normalized.enabled === true) delete normalized.enabled;
        return normalized;
      }),
    };
  return isEqual(normalize(left), normalize(right));
}
