// @vitest-environment node
import { container } from '@services/container';
import serviceIdentifier from '@services/serviceIdentifier';
import { type ToolExecutionResult, toolSchemaToJsonSchema } from 'memeloop';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { gitToolDefinition } from '../git';

const schemas = gitToolDefinition.llmToolSchemas!;
const workspace = { id: 'test-wiki-1', name: 'Shared', wikiFolderLocation: '/sleeping', hibernated: true };
const file = { commitHash: 'abc1234', filePath: 'tiddlers/Index.tid' };
const log = { entries: [{ hash: file.commitHash }], totalCount: 1, currentBranch: 'main' };
const content = { content: 'title: Index', isTruncated: true };
const git = vi.fn();
const getWorkspacesAsList = vi.fn();

async function call(toolId: keyof typeof schemas, parameters: unknown) {
  let result: ToolExecutionResult | undefined;
  await gitToolDefinition.onResponseComplete!({
    toolCall: { found: true, toolId, parameters },
    workflowContext: {},
    async executeToolCall(name: keyof typeof schemas, execute: (input: unknown) => Promise<ToolExecutionResult>) {
      expect(name).toBe(toolId);
      result = await execute(schemas[name].parse(parameters));
      return true;
    },
  } as never);
  return result;
}

beforeEach(() => {
  vi.clearAllMocks();
  getWorkspacesAsList.mockResolvedValue([
    { id: 'decoy', name: workspace.id, wikiFolderLocation: '/decoy' },
    { id: 'other', name: workspace.name, wikiFolderLocation: '/other' },
    { id: 'help', name: 'Help' },
    workspace,
  ]);
  git.mockImplementation(async (_id: string, operation: string) => operation === 'getGitLog' ? log : content);
  const services = new Map<unknown, unknown>([
    [serviceIdentifier.Workspace, { getWorkspacesAsList }],
    [serviceIdentifier.Git, { callGitOpForWorkspace: git }],
  ]);
  vi.spyOn(container, 'get').mockImplementation(id => services.get(id));
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('Desktop Git workspace selection', () => {
  it.each(['git-log', 'git-read-file'] as const)('%s publishes runnable ID-only examples', async name => {
    const schema = toolSchemaToJsonSchema(schemas[name]);
    expect(schema.required).toContain('workspaceId');
    expect(schema.additionalProperties).toBe(false);
    expect(JSON.stringify(schema)).not.toContain('workspaceName');
    const examples = schema.examples as Record<string, unknown>[];
    expect(examples).toHaveLength(name === 'git-log' ? 3 : 1);
    for (const { workspaceId, ...args } of examples) {
      expect(workspaceId).toBe(workspace.id);
      expect(await call(name, { workspaceId, ...args })).toMatchObject({ success: true });
      if (name === 'git-log') {
        expect(git).toHaveBeenLastCalledWith(workspaceId, 'getGitLog', workspace.wikiFolderLocation, expect.objectContaining(args));
      } else {
        expect(git).toHaveBeenLastCalledWith(workspaceId, 'getFileContent', workspace.wikiFolderLocation, file.commitHash, file.filePath, 200);
      }
    }
  });

  it('uses the exact ID even when an earlier display name matches it, without waking the Wiki', async () => {
    const identity = { workspaceId: workspace.id, workspaceName: workspace.name };
    const result = await call('git-log', { workspaceId: workspace.id });
    const defaults = { searchMode: 'message', page: 1, pageSize: 20 };
    expect(git).toHaveBeenCalledExactlyOnceWith(workspace.id, 'getGitLog', workspace.wikiFolderLocation, expect.objectContaining(defaults));
    expect(result).toMatchObject({ success: true, metadata: identity });
    expect(JSON.parse(result!.data!)).toEqual({ ...identity, ...log });

    const read = await call('git-read-file', { workspaceId: workspace.id, ...file });
    expect(git).toHaveBeenLastCalledWith(workspace.id, 'getFileContent', workspace.wikiFolderLocation, file.commitHash, file.filePath, 500);
    expect(read).toMatchObject({ success: true, metadata: { ...identity, ...file } });
    expect(JSON.parse(read!.data!)).toEqual({ ...identity, ...file, ...content });
  });

  it.each(['git-log', 'git-read-file'] as const)('%s rejects legacy selectors, blank IDs and unknown fields before lookup', async name => {
    const args = name === 'git-read-file' ? file : {};
    const invalidInputs = [
      {},
      { workspaceName: workspace.id },
      { workspaceId: workspace.id, workspaceName: workspace.name },
      { workspaceId: '' },
      { workspaceId: '  ' },
      { workspaceId: workspace.id, unexpected: true },
    ];
    for (const input of invalidInputs) {
      await expect(call(name, { ...args, ...input })).rejects.toThrow();
    }
    expect(getWorkspacesAsList).not.toHaveBeenCalled();
    expect(git).not.toHaveBeenCalled();
  });

  it.each(['git-log', 'git-read-file'] as const)('%s never resolves a display name, non-Wiki ID or missing ID', async name => {
    const args = name === 'git-read-file' ? file : {};
    for (const workspaceId of [workspace.name, 'help', 'missing']) {
      await expect(call(name, { workspaceId, ...args })).rejects.toThrow();
    }
    expect(getWorkspacesAsList).toHaveBeenCalledTimes(3);
    expect(git).not.toHaveBeenCalled();
  });
});
