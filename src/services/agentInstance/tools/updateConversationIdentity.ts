import { container } from '@services/container';
import type { IDeviceNetworkService } from '@services/deviceNetwork/interface';
import serviceIdentifier from '@services/serviceIdentifier';
import { conversationGetTool, conversationUpdateTool, type ToolDefinition } from 'memeloop';
import { stat } from 'node:fs/promises';
import { z } from 'zod/v4';
import type { IAgentInstanceService } from '../interface';
import { defaultConversationFolder, resolveConversationPath } from './conversationFolder';
import { defaultWikiId } from './defaultWiki';
import { defineDesktopAction, type DesktopAction } from './defineToolDefinition';

const configSchema = z.object({});
// Keep Core's private Zod installation out of Desktop's exported declarations.
type ConversationAction = ToolDefinition<typeof configSchema> & { execute: DesktopAction };

export const conversationGetDefinition: ConversationAction = defineDesktopAction({
  toolId: conversationGetTool.toolId,
  displayName: conversationGetTool.displayName,
  description: conversationGetTool.description,
  configSchema,
  llmToolSchemas: { [conversationGetTool.toolId]: conversationGetTool.parameters },
}, async (_name, input, { conversationId, signal }) => {
  signal.throwIfAborted();
  conversationGetTool.parameters.parse(input);
  const service = container.get<IAgentInstanceService>(serviceIdentifier.AgentInstance);
  const [agent, { peerId }, { folder, wiki, resources }] = await Promise.all([
    service.getAgentMetadata(conversationId),
    container.get<IDeviceNetworkService>(serviceIdentifier.DeviceNetwork).getLocalIdentity(),
    service.getConversationLocations(conversationId),
  ]);
  signal.throwIfAborted();
  if (!agent || agent.closed) throw new Error('Conversation is unavailable.');
  return {
    conversationId,
    nodeId: peerId,
    title: agent.name ?? '',
    ...(agent.shortName && { shortName: agent.shortName }),
    ...(agent.executionPeerId && { executionPeerId: agent.executionPeerId }),
    ...(resources !== undefined && { resources }),
    folder: folder?.nodeId === peerId ? folder.path : null,
    wiki: wiki?.nodeId === peerId ? wiki.workspaceId : null,
    ...(folder && folder.nodeId !== peerId && { remoteFolder: folder }),
    ...(wiki && wiki.nodeId !== peerId && { remoteWiki: wiki }),
    defaults: { folder: defaultConversationFolder, wiki: defaultWikiId },
  };
});

export const updateConversationIdentityDefinition: ConversationAction = defineDesktopAction({
  toolId: conversationUpdateTool.toolId,
  displayName: conversationUpdateTool.displayName,
  description: conversationUpdateTool.description,
  configSchema,
  llmToolSchemas: { [conversationUpdateTool.toolId]: conversationUpdateTool.parameters },
}, async (_name, input, { conversationId, signal }) => {
  signal.throwIfAborted();
  const { folder, wiki: selection, resources, ...names } = conversationUpdateTool.parameters.parse(input);
  const service = container.get<IAgentInstanceService>(serviceIdentifier.AgentInstance);
  const wiki = selection === defaultWikiId ? null : selection;
  if (folder !== undefined || wiki !== undefined || resources !== undefined) {
    const agent = await service.getAgentMetadata(conversationId);
    if (!agent || agent.closed || agent.volatile) throw new Error('Conversation is unavailable.');
    signal.throwIfAborted();
  }
  const directory = typeof folder === 'string' ? await resolveConversationPath(conversationId, folder) : folder;
  if (typeof directory === 'string' && !(await stat(directory)).isDirectory()) throw new Error('Expected an existing working directory.');
  // The host validates the local Wiki ID. Never send either resource through the naming API.
  signal.throwIfAborted();
  if (wiki !== undefined) await service.setConversationWorkspace(conversationId, wiki);
  signal.throwIfAborted();
  if (directory !== undefined) await service.setConversationFolder(conversationId, directory);
  signal.throwIfAborted();
  if (resources !== undefined) await service.setConversationResources(conversationId, resources);
  signal.throwIfAborted();
  const { updated, protectedFields } = names.title !== undefined || names.shortName !== undefined
    ? await service.updateConversationIdentity(conversationId, names, signal)
    : { updated: {}, protectedFields: [] };
  return {
    updated: { ...updated, ...(directory !== undefined && { folder: directory }), ...(wiki !== undefined && { wiki }), ...(resources !== undefined && { resources }) },
    protectedFields,
  };
});
