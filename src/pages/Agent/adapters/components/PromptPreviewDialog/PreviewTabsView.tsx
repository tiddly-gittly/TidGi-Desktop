import { PromptExecutionInspector } from '@memeloop/react-ui/agent/prompts';
import { Alert, Box, LinearProgress, Typography } from '@mui/material';
import type { TFunction } from 'i18next';
import type { PromptPreviewAuditPage, PromptPreviewController, PromptPreviewDialogState, PromptPreviewPromptPathNode } from 'memeloop';
import React, { useMemo } from 'react';
import { useTranslation } from 'react-i18next';

const AUDIT_SOURCE_KEYS = {
  'context-compaction-summary': 'Prompt.AuditSource.CompactionSummary',
  'conversation-message': 'Prompt.AuditSource.ConversationMessage',
  'preview-input': 'Prompt.AuditSource.PreviewInput',
  prompt: 'Prompt.AuditSource.Prompt',
  system: 'Prompt.AuditSource.System',
  tool: 'Prompt.AuditSource.Tool',
} as const;

// Match both the built-in ID and its default caption. A renamed node belongs to the user.
const BUILTIN_SOURCES = [
  [/^builtin-system$/u, 'System prompt', 'Prompt.AuditSource.System'],
  [/^tidgi-message-format$/u, 'TidGi message format', 'Prompt.BuiltinSource.MessageFormat'],
  [/^builtin:goal$/u, 'Goal', 'Prompt.BuiltinSource.Goal'],
  [/^cli:project-memory$/u, 'Project Memory', 'Prompt.BuiltinSource.ProjectMemory'],
  [/^workspaces-list-.+/u, 'Available Workspaces', 'Schema.WorkspacesList.Title'],
  [/^ask-question-tool-list-.+/u, 'Ask Question Tools', 'Prompt.BuiltinSource.AskQuestion'],
  [/^spawnAgent-tool-list-.+/u, 'Spawn Sub-Agent Tools', 'Prompt.BuiltinSource.SpawnAgent'],
  [/^wikiOperation-tool-list-.+/u, 'Wiki Operation Tool', 'Schema.WikiOperation.Title'],
  [/^wikiSearch-tool-list-.+/u, 'Wiki search tool', 'Schema.WikiSearch.Title'],
  [/^git-tool-list-.+/u, 'Git Tools', 'Schema.Git.Title'],
  [/^mcpClient-content-.+/u, 'MCP Tools', 'Prompt.BuiltinSource.McpTools'],
  [/^webFetch-tool-list-.+/u, 'Web Fetch Tools', 'Prompt.BuiltinSource.WebFetch'],
  [/^getErrors-tool-list-.+/u, 'Wiki Get Errors Tools', 'Prompt.BuiltinSource.GetErrors'],
] as const;

function localizePage(page: PromptPreviewAuditPage, t: TFunction<'agent'>): PromptPreviewAuditPage {
  function localize<T extends PromptPreviewPromptPathNode>(node: T): T {
    const source = BUILTIN_SOURCES.find(([pattern]) => pattern.test(node.id));
    if (!source || (node.caption && node.caption !== node.id && node.caption !== source[1])) return node;
    return { ...node, caption: t(source[2]) };
  }
  return {
    ...page,
    items: page.items.map(item => {
      if (!item.promptPath && !item.inlineSources) return item;
      return { ...item, promptPath: item.promptPath?.map(localize), inlineSources: item.inlineSources?.map(localize) };
    }),
  };
}

interface PreviewTabsViewProps {
  isFullScreen: boolean;
  state: PromptPreviewDialogState;
  controller: PromptPreviewController;
  historical?: boolean;
}

export function PreviewTabsView({ isFullScreen, state, controller, historical = false }: PreviewTabsViewProps) {
  const { t, i18n } = useTranslation('agent');
  const audit = state.result?.audit;
  const displayAudit = useMemo(() => audit && { ...audit, initialPage: localizePage(audit.initialPage, t) }, [audit, t]);
  const displayController = useMemo<Pick<PromptPreviewController, 'getAuditPage' | 'getAuditDetail'>>(() => ({
    async getAuditPage(request, options) {
      return localizePage(await controller.getAuditPage(request, options), t);
    },
    getAuditDetail: (request, options) => controller.getAuditDetail(request, options),
  }), [controller, t]);
  if (historical && state.loading) return <LinearProgress aria-label={t('Prompt.Loading')} />;
  const errorMessage = historical ? t('Prompt.LastRequestFailed') : t('Prompt.Progress.Error');
  if (state.currentStep === 'error') {
    const missing = historical && state.lastRequestUnavailable === true;
    return (
      <Alert severity={missing ? 'info' : 'error'} sx={{ m: 2 }}>
        {missing ? t('Prompt.LastRequestUnavailable') : errorMessage}
      </Alert>
    );
  }
  if (!displayAudit) return null;
  return (
    <Box data-testid='prompt-preview-execution-audit' sx={{ overflow: 'auto', p: isFullScreen ? 1 : 2, height: isFullScreen ? '100%' : 'auto', minHeight: 240 }}>
      <Typography variant='body2' sx={{ mb: 1 }}>{historical ? t('Prompt.LastRequestDescription') : t('Prompt.NextRequestDescription')}</Typography>
      <Typography variant='caption' component='div' sx={{ mb: 1, color: 'text.secondary' }}>
        {historical ? t('Prompt.RequestMessageCount') : t('Prompt.MessageCount')}: {displayAudit.contextStats.messageCount}
        {' · '}
        {t('Prompt.CompactionSummaryCount')}: {displayAudit.contextStats.compactionSummaryCount}
      </Typography>
      <PromptExecutionInspector
        audit={displayAudit}
        controller={displayController}
        view={state.activeTab}
        onViewChange={view => {
          controller.setActiveTab(view);
        }}
        onFieldSelect={historical ? undefined : paths => {
          controller.setFormFieldsToScrollTo(paths);
        }}
        labels={{
          tree: t('Prompt.Tree'),
          flat: t('Prompt.Flat'),
          request: t('Prompt.ModelRequest'),
          back: t('CreateAgent.Back'),
          earlier: t('Prompt.PreviousPage'),
          later: t('Prompt.NextPage'),
          loading: t('Prompt.Loading'),
          error: errorMessage,
          empty: t('Prompt.NoMessages'),
          editSource: t('Prompt.Edit'),
          source: source => t(AUDIT_SOURCE_KEYS[source]),
          role: role => t(`Prompt.Role.${role}`, { defaultValue: role }),
        }}
      />
      {!historical && state.lastUpdated && (
        <Typography variant='caption' component='div' sx={{ mt: 2, textAlign: 'right', color: 'text.secondary' }}>
          {t('Prompt.LastUpdated')}: {state.lastUpdated.toLocaleTimeString(i18n.resolvedLanguage ?? i18n.language)}
        </Typography>
      )}
    </Box>
  );
}
