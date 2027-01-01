import { USER_DATA_FOLDER } from '@/constants/appPaths';
import { container } from '@services/container';
import serviceIdentifier from '@services/serviceIdentifier';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import type { IAgentInstanceService } from '../interface';

export const defaultConversationFolder = path.join(USER_DATA_FOLDER, 'meme-loop-workspace');

export async function resolveConversationFolder(conversationId?: string): Promise<string> {
  if (conversationId) {
    const selected = await container.get<IAgentInstanceService>(serviceIdentifier.AgentInstance).getConversationFolder(conversationId);
    if (selected !== null && selected !== undefined) {
      if (!path.isAbsolute(selected)) throw new Error('Expected an absolute conversation folder.');
      return selected;
    }
  }
  await mkdir(defaultConversationFolder, { recursive: true });
  return defaultConversationFolder;
}

/** Resolve on the executing node. A Wiki binding is never a shell working directory. */
export async function resolveConversationPath(conversationId?: string, input?: string): Promise<string> {
  if (input !== undefined) {
    if (!input.trim() || input.includes('\0')) throw new Error('Invalid local path.');
    if (path.isAbsolute(input)) return path.resolve(input);
  }
  return path.resolve(await resolveConversationFolder(conversationId), input ?? '.');
}
