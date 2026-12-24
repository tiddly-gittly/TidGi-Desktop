import { i18n } from '@services/libs/i18n';
import { BrowserWindow, dialog, type MessageBoxOptions } from 'electron';
import type { WikiToolDescriptor } from './tools';

export interface WikiToolAccess {
  conversationId: string;
  workspaceId: string;
  workspaceName: string;
  peerId: string;
  tool: Pick<WikiToolDescriptor, 'name' | 'title' | 'description' | 'revision'>;
}

export async function confirmWikiTool({ workspaceName, peerId, tool }: WikiToolAccess, signal: AbortSignal): Promise<boolean> {
  const display = (value: string) => value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ').slice(0, 512);
  const options: MessageBoxOptions = {
    signal,
    type: 'question',
    title: i18n.t('agent:ToolApproval.RequireApproval'),
    message: i18n.t('agent:WikiTool.Confirm', { tool: display(tool.name), workspace: display(workspaceName) }),
    detail: [
      display(tool.description),
      display(tool.title),
      `${i18n.t('agent:WikiTool.Requester')}: ${display(peerId)}`,
      `SHA-256: ${tool.revision}`,
    ].join('\n'),
    buttons: [i18n.t('Cancel'), i18n.t('agent:ToolApproval.Allow')],
    defaultId: 0,
    cancelId: 0,
    noLink: true,
  };
  const parent = BrowserWindow.getFocusedWindow();
  const result = await (parent ? dialog.showMessageBox(parent, options) : dialog.showMessageBox(options));
  return result.response === 1;
}

/** The main process owns consent. Parallel calls share a single review for this conversation and code version. */
export class WikiToolConsent {
  private readonly sessions = new Map<string, { closed: AbortController; grants: Map<string, Promise<boolean>> }>();

  public constructor(private readonly confirm = confirmWikiTool) {}

  public close(conversationId: string) {
    this.sessions.get(conversationId)?.closed.abort();
    this.sessions.delete(conversationId);
  }

  public async require(access: WikiToolAccess, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    const { conversationId, peerId, workspaceId, tool } = access;
    let session = this.sessions.get(conversationId);
    if (!session) {
      session = { closed: new AbortController(), grants: new Map() };
      this.sessions.set(conversationId, session);
    }
    const { grants, closed } = session;
    const key = JSON.stringify([peerId, workspaceId, tool.revision]);
    let pending = grants.get(key);
    if (!pending) {
      const review = signal ? AbortSignal.any([closed.signal, signal]) : closed.signal;
      pending = this.confirm(access, review).then(allowed => {
        review.throwIfAborted();
        return allowed;
      });
      grants.set(key, pending);
    }
    try {
      if (!await pending) throw new Error('rpc_permission_denied');
    } catch (error) {
      if (grants.get(key) === pending) grants.delete(key);
      throw error;
    }
    closed.signal.throwIfAborted();
    signal?.throwIfAborted();
  }
}
