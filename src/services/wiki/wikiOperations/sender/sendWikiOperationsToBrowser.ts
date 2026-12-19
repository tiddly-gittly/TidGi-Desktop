/**
 * Can't use logger in this file:
 * ERROR in Circular dependency detected: src/services/libs/log/index.ts -> src/services/libs/log/rendererTransport.ts -> src/services/wiki/wikiOperations.ts -> src/services/libs/log/index.ts
 */

import { WikiChannel } from '@/constants/channels';
import { WikiStateKey } from '@/constants/wiki';
import { container } from '@services/container';
import { sendToMainWindowAndAwait, sendToMainWindowNoWait } from '@services/libs/sendToMainWindow';
import serviceIdentifier from '@services/serviceIdentifier';
import type { IWindowService } from '@services/windows/interface';
import { WindowNames } from '@services/windows/WindowProperties';
import type { ITiddlerFields } from 'tiddlywiki';
import type { ChatBoundNote, RelatedChatChange } from '../executor/scripts/common';
import { takeWikiToolAction } from './wikiToolAction';

const sendNoWait = sendToMainWindowNoWait;
const sendAndWait = sendToMainWindowAndAwait;
/**
 * Handle sending message to trigger operations defined in `src/services/wiki/wikiOperations/executor/wikiOperationInBrowser.ts`
 */
export const getSendWikiOperationsToBrowser = (workspaceID: string) => (({
  [WikiChannel.createProgress]: (message: string): void => {
    const windowService = container.get<IWindowService>(serviceIdentifier.Window);
    const createWorkspaceWindow = windowService.get(WindowNames.addWorkspace);
    createWorkspaceWindow?.webContents.send(WikiChannel.createProgress, message);
  },

  [WikiChannel.syncProgress]: (message: string): void => {
    sendNoWait(WikiChannel.syncProgress, workspaceID, [message]);
  },

  [WikiChannel.deleteTiddler]: (title: string): void => {
    sendNoWait(WikiChannel.deleteTiddler, workspaceID, [title]);
  },

  [WikiChannel.generalNotification]: (message: string): void => {
    sendNoWait(WikiChannel.generalNotification, workspaceID, [message]);
  },

  [WikiChannel.openTiddler]: (tiddlerName: string): void => {
    sendNoWait(WikiChannel.openTiddler, workspaceID, [tiddlerName]);
  },

  [WikiChannel.setState]: (stateKey: WikiStateKey, content: string): void => {
    sendNoWait(WikiChannel.setState, workspaceID, [stateKey, content]);
  },

  [WikiChannel.getTiddlersAsJson]: async <T extends ITiddlerFields>(filterString: string): Promise<T | undefined> => {
    return await sendAndWait<T>(WikiChannel.getTiddlersAsJson, workspaceID, [filterString]);
  },

  [WikiChannel.runFilter]: async <T extends string[]>(filterString: string): Promise<T | undefined> => {
    return await sendAndWait<T>(WikiChannel.runFilter, workspaceID, [filterString]);
  },

  [WikiChannel.searchNoteTitles]: (query: string, limit: number) => sendAndWait(WikiChannel.searchNoteTitles, workspaceID, [query, limit]),

  [WikiChannel.chatBoundNotes]: (conversationId: string) => sendAndWait<ChatBoundNote[]>(WikiChannel.chatBoundNotes, workspaceID, [conversationId]),

  [WikiChannel.relatedChats]: (title: string, change: RelatedChatChange) => sendAndWait(WikiChannel.relatedChats, workspaceID, [title, change]),

  [WikiChannel.addTiddler]: async (
    title: string,
    text: string,
    meta?: Record<string, unknown>,
    options?: { timeout?: number; withDate?: boolean },
  ): Promise<void> => {
    const extraMeta = typeof meta === 'object' ? JSON.stringify(meta) : '{}';
    await sendAndWait(WikiChannel.addTiddler, workspaceID, [title, text, extraMeta, JSON.stringify(options ?? {})], options);
  },

  [WikiChannel.setTiddlerText]: async (title: string, value: string, options?: { timeout?: number }): Promise<void> => {
    await sendAndWait(WikiChannel.setTiddlerText, workspaceID, [title, value], options);
  },

  [WikiChannel.getTiddlerText]: async (title: string): Promise<string | undefined> => {
    return await sendAndWait<string>(WikiChannel.getTiddlerText, workspaceID, [title]);
  },

  [WikiChannel.getTiddler]: async (title: string): Promise<ITiddlerFields | undefined> => {
    return await sendAndWait<ITiddlerFields>(WikiChannel.getTiddler, workspaceID, [title]);
  },

  [WikiChannel.renderWikiText]: async (content: string): Promise<string | undefined> => {
    return await sendAndWait(WikiChannel.renderWikiText, workspaceID, [content]);
  },

  [WikiChannel.renderTiddlerOuterHTML]: async (title: string): Promise<string | undefined> => {
    return await sendAndWait<string>(WikiChannel.renderTiddlerOuterHTML, workspaceID, [title]);
  },

  [WikiChannel.dispatchEvent]: async (content: string): Promise<string | undefined> => {
    return await sendAndWait(WikiChannel.dispatchEvent, workspaceID, [content]);
  },

  [WikiChannel.executeWikiToolAction]: async (permit: object) => {
    const payload = takeWikiToolAction(workspaceID, permit);
    const timeout = 10_000;
    return await sendAndWait<string | null>(WikiChannel.executeWikiToolAction, workspaceID, [payload, Date.now() + timeout], { timeout });
  },

  [WikiChannel.invokeActionsByTag]: async (tag: string, data: Record<string, unknown>): Promise<string | undefined> => {
    return await sendAndWait(WikiChannel.invokeActionsByTag, workspaceID, [tag, JSON.stringify(data)]);
  },

  // invokeActionString is a temporary operation not yet in WikiChannel enum

  invokeActionString: async (title: string, data: Record<string, unknown>): Promise<string | undefined> => {
    return await sendAndWait('invokeActionString', workspaceID, [title, JSON.stringify(data)]);
  },
}) as const);
export type ISendWikiOperationsToBrowser = ReturnType<typeof getSendWikiOperationsToBrowser>;
