import type { AgentDefinition, WorkflowScope } from './interface';

type Profile = Pick<AgentDefinition, 'metadata'>;

export function isScopedWorkflow({ metadata }: Profile): boolean {
  return metadata?.workspaceId != null || metadata?.workspaceName != null;
}

export function matchesWorkflowScope(profile: Profile, scope: WorkflowScope): boolean {
  if (!isScopedWorkflow(profile)) return true;
  const { workspaceId, workspaceName } = profile.metadata!;
  return !!scope.workspaceId && (workspaceId == null || workspaceId === scope.workspaceId) &&
    (workspaceName == null || (!!scope.workspaceName && workspaceName === scope.workspaceName));
}
