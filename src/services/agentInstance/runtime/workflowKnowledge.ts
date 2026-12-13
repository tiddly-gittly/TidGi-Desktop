import { WikiChannel } from '@/constants/channels';
import type { IWikiService } from '@services/wiki/interface';
import type { IWorkspaceService } from '@services/workspaces/interface';
import type { AgentFrameworkContext, WorkflowSettings } from 'memeloop';
import { writableKnowledgeWorkspace } from '../workflowSettings';

/** A narrow, versioned note port. Never fall back to the active/default wiki. */
export function createWorkflowKnowledge(options: {
  authorize: (conversationId: string) => Promise<WorkflowSettings | undefined>;
  workspaces: Pick<IWorkspaceService, 'get'>;
  wiki: Pick<IWikiService, 'wikiOperationInServer'>;
}): NonNullable<AgentFrameworkContext['workflowKnowledge']> {
  return {
    async writeAndRead({ conversationId, title, text, signal }) {
      signal?.throwIfAborted();
      const settings = await options.authorize(conversationId);
      const id = settings?.knowledgeWorkspaceId;
      if (settings?.noteHandoff !== true || typeof id !== 'string' || !id || !text.trim() || !title.startsWith(`Memeloop/${conversationId}/`)) {
        throw new Error('workflow_knowledge_not_authorized');
      }
      const workspace = await options.workspaces.get(id);
      if (!writableKnowledgeWorkspace(workspace) || workspace.id !== id) throw new Error('workflow_knowledge_workspace_unavailable');
      signal?.throwIfAborted();
      const read = () => options.wiki.wikiOperationInServer(WikiChannel.getTiddlerText, id, [title], signal);
      const existing = await read();
      signal?.throwIfAborted();
      if (existing == null) {
        await options.wiki.wikiOperationInServer(WikiChannel.addTiddler, id, [
          title,
          text,
          JSON.stringify({ type: 'text/plain' }),
          JSON.stringify({ withDate: true }),
        ], signal);
        signal?.throwIfAborted();
        if (await read() !== text) throw new Error('workflow_knowledge_verification_failed');
      } else if (existing !== text) {
        throw new Error('workflow_knowledge_version_conflict');
      }
      signal?.throwIfAborted();
      return JSON.stringify({ workspaceId: id, workspaceName: workspace.name, title });
    },
  };
}
