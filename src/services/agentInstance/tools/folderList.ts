import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod/v4';
import { resolveConversationPath } from './conversationFolder';
import { defineDesktopAction } from './defineToolDefinition';

const toolId = 'folder-list';
const description = 'Browse local subdirectories on this device. Omit path to use the current working directory. Relative paths start there.';
const parameters = z.strictObject({
  path: z.string().regex(/\S/u).optional(),
  offset: z.number().int().nonnegative().optional(),
  limit: z.number().int().positive().optional(),
}).meta({ title: toolId, description });

/** Shared with paired-device RPC. Validate here too: RPC need not pass through tool parsing. */
export async function listFolders(input: z.input<typeof parameters> = {}, conversationId?: string, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const { path: requested, offset = 0, limit = 100 } = parameters.parse(input);
  const directory = await resolveConversationPath(conversationId, requested);
  signal?.throwIfAborted();
  const entries = await readdir(directory, { withFileTypes: true });
  signal?.throwIfAborted();
  const names = entries.filter(entry => entry.isDirectory()).map(entry => entry.name).sort();
  const folders = names.slice(offset, offset + limit);
  const nextOffset = offset + folders.length;
  const parent = path.dirname(directory);
  return {
    path: directory,
    parent: parent === directory ? null : parent,
    folders,
    offset,
    total: names.length,
    ...(nextOffset < names.length && { nextOffset }),
  };
}

export const folderListDefinition = defineDesktopAction({
  toolId,
  displayName: 'List local folders',
  description,
  configSchema: z.object({}),
  llmToolSchemas: { [toolId]: parameters },
}, (_name, input, invocation) => listFolders(input, invocation.conversationId, invocation.signal));
