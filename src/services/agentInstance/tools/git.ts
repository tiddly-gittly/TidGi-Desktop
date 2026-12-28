/**
 * Git Tool
 * Provides git log search (message/file/date range) and file content retrieval for commits.
 */
import { container } from '@services/container';
import type { IGitLogOptions, IGitService } from '@services/git/interface';
import { i18n } from '@services/libs/i18n';
import { t } from '@services/libs/i18n/placeholder';
import { logger } from '@services/libs/log';
import serviceIdentifier from '@services/serviceIdentifier';
import type { ToolExecutionResult } from 'memeloop';
import { z } from 'zod/v4';
import { defineDesktopTool } from './defineToolDefinition';
import { listWikiWorkspaces } from './wikiWorkspace';

export const GitToolParameterSchema = z.object({}).meta({
  title: t('Schema.Git.Title'),
  description: t('Schema.Git.Description'),
});

export type GitToolParameter = z.infer<typeof GitToolParameterSchema>;

export function getGitToolParameterSchema() {
  return GitToolParameterSchema;
}

const workspaceIdSchema = z.string().min(1).regex(/\S/u).meta({
  title: t('Schema.Git.Tool.Parameters.workspaceId.Title'),
  description: t('Schema.Git.Tool.Parameters.workspaceId.Description'),
});

const GitLogToolSchema = z.strictObject({
  workspaceId: workspaceIdSchema,
  searchMode: z.enum(['message', 'file', 'dateRange', 'none']).default('message').meta({
    title: t('Schema.Git.Tool.Parameters.searchMode.Title'),
    description: t('Schema.Git.Tool.Parameters.searchMode.Description'),
  }),
  searchQuery: z.string().optional().meta({
    title: t('Schema.Git.Tool.Parameters.searchQuery.Title'),
    description: t('Schema.Git.Tool.Parameters.searchQuery.Description'),
  }),
  filePath: z.string().optional().meta({
    title: t('Schema.Git.Tool.Parameters.filePath.Title'),
    description: t('Schema.Git.Tool.Parameters.filePath.Description'),
  }),
  since: z.string().optional().meta({
    title: t('Schema.Git.Tool.Parameters.since.Title'),
    description: t('Schema.Git.Tool.Parameters.since.Description'),
  }),
  until: z.string().optional().meta({
    title: t('Schema.Git.Tool.Parameters.until.Title'),
    description: t('Schema.Git.Tool.Parameters.until.Description'),
  }),
  page: z.number().int().positive().default(1).meta({
    title: t('Schema.Git.Tool.Parameters.page.Title'),
    description: t('Schema.Git.Tool.Parameters.page.Description'),
  }),
  pageSize: z.number().int().positive().default(20).meta({
    title: t('Schema.Git.Tool.Parameters.pageSize.Title'),
    description: t('Schema.Git.Tool.Parameters.pageSize.Description'),
  }),
}).meta({
  title: 'git-log',
  description: 'Search git commits by message, file path, or date range',
  examples: [
    {
      workspaceId: 'test-wiki-1',
      searchMode: 'message',
      searchQuery: 'fix bug',
      page: 1,
      pageSize: 10,
    },
    {
      workspaceId: 'test-wiki-1',
      searchMode: 'file',
      filePath: 'tiddlers/Index.tid',
      page: 1,
      pageSize: 10,
    },
    {
      workspaceId: 'test-wiki-1',
      searchMode: 'dateRange',
      since: '2024-01-01T00:00:00Z',
      until: '2024-12-31T23:59:59Z',
    },
  ],
});

type GitLogParameters = z.infer<typeof GitLogToolSchema>;

const GitReadFileToolSchema = z.strictObject({
  workspaceId: workspaceIdSchema,
  commitHash: z.string().meta({
    title: t('Schema.Git.Tool.Parameters.commitHash.Title'),
    description: t('Schema.Git.Tool.Parameters.commitHash.Description'),
  }),
  filePath: z.string().meta({
    title: t('Schema.Git.Tool.Parameters.filePath.Title'),
    description: t('Schema.Git.Tool.Parameters.filePath.Description'),
  }),
  maxLines: z.number().int().positive().default(500).meta({
    title: t('Schema.Git.Tool.Parameters.maxLines.Title'),
    description: t('Schema.Git.Tool.Parameters.maxLines.Description'),
  }),
}).meta({
  title: 'git-read-file',
  description: 'Read a specific file content from a given commit',
  examples: [
    {
      workspaceId: 'test-wiki-1',
      commitHash: 'abc1234',
      filePath: 'tiddlers/Index.tid',
      maxLines: 200,
    },
  ],
});

type GitReadFileParameters = z.infer<typeof GitReadFileToolSchema>;

async function resolveWorkspace(id: string) {
  // Git reads the folder directly, even when the Wiki worker is asleep.
  const target = (await listWikiWorkspaces()).find(workspace => workspace.id === id);
  if (!target) throw new Error(i18n.t('Tool.Git.Error.WorkspaceNotFound', { ns: 'agent', workspaceId: id }));
  return target;
}

async function executeGitLog(parameters: GitLogParameters): Promise<ToolExecutionResult> {
  const { id: workspaceId, wikiFolderLocation, name: workspaceName } = await resolveWorkspace(parameters.workspaceId);

  const gitService = container.get<IGitService>(serviceIdentifier.Git);
  const options: IGitLogOptions = {
    searchMode: parameters.searchMode,
    searchQuery: parameters.searchQuery,
    filePath: parameters.filePath,
    since: parameters.since,
    until: parameters.until,
    page: parameters.page,
    pageSize: parameters.pageSize,
  };

  logger.debug('Executing git log search', { workspaceID: workspaceId, options });
  const result = await gitService.callGitOpForWorkspace(workspaceId, 'getGitLog', wikiFolderLocation, options);

  return {
    success: true,
    data: JSON.stringify({
      workspaceId,
      workspaceName,
      totalCount: result.totalCount,
      currentBranch: result.currentBranch,
      entries: result.entries,
    }),
    metadata: { workspaceId, workspaceName, searchMode: parameters.searchMode, page: parameters.page, pageSize: parameters.pageSize },
  };
}

async function executeGitReadFile(parameters: GitReadFileParameters): Promise<ToolExecutionResult> {
  const { id: workspaceId, wikiFolderLocation, name: workspaceName } = await resolveWorkspace(parameters.workspaceId);

  const gitService = container.get<IGitService>(serviceIdentifier.Git);
  logger.debug('Reading file from commit', { workspaceID: workspaceId, filePath: parameters.filePath, commitHash: parameters.commitHash });

  const fileResult = await gitService.callGitOpForWorkspace(
    workspaceId,
    'getFileContent',
    wikiFolderLocation,
    parameters.commitHash,
    parameters.filePath,
    parameters.maxLines,
  );

  return {
    success: true,
    data: JSON.stringify({
      workspaceId,
      workspaceName,
      commitHash: parameters.commitHash,
      filePath: parameters.filePath,
      content: fileResult.content,
      isTruncated: fileResult.isTruncated,
    }),
    metadata: { workspaceId, workspaceName, commitHash: parameters.commitHash, filePath: parameters.filePath },
  };
}

export const gitToolDefinition = defineDesktopTool({
  toolId: 'git',
  displayName: t('Schema.Git.Title'),
  description: t('Schema.Git.Description'),
  configSchema: GitToolParameterSchema,
  llmToolSchemas: {
    'git-log': GitLogToolSchema,
    'git-read-file': GitReadFileToolSchema,
  },

  async onResponseComplete({ toolCall, executeToolCall, workflowContext }) {
    if (!toolCall) return;
    if (!toolCall.found) return;
    if (workflowContext.operationSignal?.aborted) return;

    if (toolCall.toolId === 'git-log') {
      await executeToolCall('git-log', executeGitLog);
      return;
    }

    if (toolCall.toolId === 'git-read-file') {
      await executeToolCall('git-read-file', executeGitReadFile);
    }
  },
});
