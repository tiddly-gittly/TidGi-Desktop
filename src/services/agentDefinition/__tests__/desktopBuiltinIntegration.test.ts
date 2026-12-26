import type { IAgentInstanceService } from '@services/agentInstance/interface';
import { container } from '@services/container';
import type { IDatabaseService } from '@services/database/interface';
import serviceIdentifier from '@services/serviceIdentifier';
import { getBuiltinPersonas } from 'memeloop';
import { nanoid } from 'nanoid';
import { beforeAll, describe, expect, it } from 'vitest';
import { getDefaultAgentDefinitionId } from '../defaults';
import type { IAgentDefinitionService } from '../interface';
import { resolveDesktopToolPolicy } from '../toolPolicy';

describe('Desktop built-in Personas', () => {
  let definitions: IAgentDefinitionService;
  let instances: IAgentInstanceService;

  beforeAll(async () => {
    await container.get<IDatabaseService>(serviceIdentifier.Database).initializeForApp();
    definitions = container.get<IAgentDefinitionService>(serviceIdentifier.AgentDefinition);
    instances = container.get<IAgentInstanceService>(serviceIdentifier.AgentInstance);
    await definitions.initialize();
    await instances.initialize();
  });

  it('keeps the original Persona through instance creation, without persisting a host tool catalog', async () => {
    const id = getDefaultAgentDefinitionId();
    const instance = await instances.createAgent(id, { id: nanoid(), volatile: true });
    expect(instance.agentDefId).toBe(id);
    for (const persona of getBuiltinPersonas()) {
      const saved = await definitions.getAgentDef(persona.id);
      expect(saved).toEqual(persona);
      expect(resolveDesktopToolPolicy(saved?.toolPolicy).options?.wikiSearch).toEqual({ sourceType: 'wiki' });
    }
  });
});
