// @vitest-environment node
import 'reflect-metadata';
import { AgentDefinitionEntity, AgentInstanceEntity, AgentInstanceMessageEntity } from '@services/database/schema/agent';
import { AgentRunStateEntity, ConversationListStateEntity, ConversationMetadataFieldEntity } from '@services/database/schema/conversationEvent';
import { DataSource } from 'typeorm';
import { afterEach, expect, it, vi } from 'vitest';
import { AgentInstanceService } from '../index';
import { AgentInstanceServiceIPCDescriptor } from '../interface';

const original = { contributions: { prompts: [{ id: 'system', text: 'Old' }] }, toolPolicy: { allowedTools: ['git'] }, workflowInputs: { scope: 'old' } };
const draft = { contributions: { prompts: [], promptTrees: { extra: [] } }, toolPolicy: { allowedTools: [] }, workflowInputs: { scope: 'new' } };
const conversationId = 'chat';
const definitionId = 'assistant';
const hostField = { conversationId, field: 'executionPeerId' };
type Compact = (input: { conversationId: string; definitionId: string; apply: () => Promise<void> }) => Promise<void>;

let db: DataSource;
afterEach(async () => {
  if (db?.isInitialized) await db.destroy();
});

async function fixture() {
  db = await new DataSource({
    type: 'better-sqlite3',
    database: ':memory:',
    synchronize: true,
    entities: [AgentDefinitionEntity, AgentInstanceEntity, AgentInstanceMessageEntity, AgentRunStateEntity, ConversationListStateEntity, ConversationMetadataFieldEntity],
  }).initialize();
  const instances = db.getRepository(AgentInstanceEntity);
  const messages = db.getRepository(AgentInstanceMessageEntity);
  const hosts = db.getRepository(ConversationMetadataFieldEntity);
  for (const id of [definitionId, 'other']) {
    await db.getRepository(AgentDefinitionEntity).insert({ id, name: id, description: '', version: '1' });
  }
  await instances.insert({ id: conversationId, agentDefId: definitionId, status: { state: 'idle' }, ...original });
  await hosts.insert({ ...hostField, originNodeId: 'desktop', lamportClock: 1, eventId: 'create', valueJson: '"desktop"' });
  const compactBeforeEdit = vi.fn<Compact>(async ({ apply }) => apply());
  const getCoreRuntime = vi.fn<() => Promise<{ compactBeforeEdit?: Compact }>>(async () => ({ compactBeforeEdit }));
  const service = new AgentInstanceService();
  Object.assign(service, {
    dataSource: db,
    agentInstanceRepository: instances,
    agentMessageRepository: messages,
    deviceNetworkService: { getLocalIdentity: async () => ({ peerId: 'desktop' }) },
    memeLoopRuntime: { getCoreRuntime },
    agentBrowserService: { tabs$: { observed: false } },
  });
  const refresh = vi.spyOn(service, 'refreshConversationMetadata');
  const save = () => service.compactAndUpdateAgentConfig(conversationId, definitionId, draft);
  const read = async () => {
    const { contributions, toolPolicy, workflowInputs } = await instances.findOneByOrFail({ id: conversationId });
    return { contributions, toolPolicy, workflowInputs };
  };
  return { service, instances, hosts, messages, compactBeforeEdit, getCoreRuntime, save, read, refresh };
}

it('rejects invalid edits before compaction', async () => {
  const f = await fixture();
  for (const input of [{ status: {} }, { contributions: { settings: { invalid: [] } } }, { toolPolicy: { allowedTools: 'git' } }, { workflowInputs: { invalid: false } }]) {
    await expect(f.service.compactAndUpdateAgentConfig(conversationId, definitionId, input as never)).rejects.toThrow();
  }
  expect(f.getCoreRuntime).not.toHaveBeenCalled();
  expect(await f.read()).toEqual(original);
});

it('exposes the IPC and only changes the idle local instance inside Core apply, without synthetic messages', async () => {
  const ipc = AgentInstanceServiceIPCDescriptor.properties;
  expect(ipc.compactAndUpdateAgentConfig).toBe(ipc.updateAgent);
  const f = await fixture();
  f.compactBeforeEdit.mockImplementation(async input => {
    expect(input).toMatchObject({ conversationId, definitionId });
    expect(await f.read()).toEqual(original);
    await input.apply();
    expect(await f.read()).toEqual(draft);
  });
  await f.save();
  expect(f.getCoreRuntime).toHaveBeenCalledOnce();
  expect(f.compactBeforeEdit).toHaveBeenCalledOnce();
  expect(f.refresh).toHaveBeenCalledWith([conversationId]);
  expect(await f.messages.count()).toBe(0);
});

it('rejects a stale, remote or working conversation before asking Core to compact', async () => {
  const f = await fixture();
  await f.instances.update(conversationId, { agentDefId: 'other' });
  await expect(f.save()).rejects.toThrow('assistant has changed');
  await f.instances.update(conversationId, { agentDefId: definitionId });
  await f.hosts.update(hostField, { valueJson: '"remote"' });
  await expect(f.save()).rejects.toThrow('local execution');
  await f.hosts.update(hostField, { valueJson: '"desktop"' });
  await f.instances.update(conversationId, { status: { state: 'working' } });
  await expect(f.save()).rejects.toThrow('current response');
  expect(f.getCoreRuntime).not.toHaveBeenCalled();
  expect(await f.read()).toEqual(original);
});

it('propagates compaction failures and never falls back to saving without apply', async () => {
  const f = await fixture();
  const failure = new Error('Compaction failed');
  f.getCoreRuntime.mockResolvedValueOnce({});
  await expect(f.save()).rejects.toThrow('unavailable');
  f.compactBeforeEdit.mockRejectedValueOnce(failure).mockResolvedValueOnce(undefined);
  await expect(f.save()).rejects.toBe(failure);
  await expect(f.save()).rejects.toThrow('did not apply');
  expect(await f.read()).toEqual(original);
  expect(await f.messages.count()).toBe(0);
  expect(f.refresh).not.toHaveBeenCalled();
});

it.each(['definition', 'host', 'queued run'] as const)('rechecks a changed %s at apply time and rolls back the edit', async change => {
  const f = await fixture();
  f.compactBeforeEdit.mockImplementation(async ({ apply }) => {
    if (change === 'definition') await f.instances.update(conversationId, { agentDefId: 'other' });
    if (change === 'host') await f.hosts.update(hostField, { valueJson: '"remote"' });
    if (change === 'queued run') {
      await db.getRepository(AgentRunStateEntity).insert({
        conversationId,
        definitionId,
        runId: 'run',
        requestPeerId: 'desktop',
        requestId: 'request',
        turnId: 'turn',
        payloadDigest: 'digest',
        state: 'queued',
        acceptedAt: 1,
        updatedAt: 1,
      });
    }
    await apply();
  });
  await expect(f.save()).rejects.toThrow(/assistant has changed|local execution|current response/u);
  expect(f.compactBeforeEdit).toHaveBeenCalledOnce();
  expect(await f.read()).toEqual(original);
  expect(f.refresh).not.toHaveBeenCalled();
});
