import { WikiChannel } from '@/constants/channels';
import { getTiddlerDeepLink } from '@/constants/urls';
import { TabListDropdown } from '@/pages/Agent/components/TabBar/TabListDropdown';
import { DesktopAgentSessionViewModel } from '@/pages/Agent/store/agentSessionViewModel';
import { useTabStore } from '@/pages/Agent/store/tabStore';
import type { IChatTab, TabItem } from '@/pages/Agent/types/tab';
import { useAIConfigManagement } from '@/windows/Preferences/sections/ExternalAPI/useAIConfigManagement';
import {
  type AgentChatErrorPresentation,
  AgentChatShell,
  AgentSessionProvider,
  type ComposerAction,
  SelectorRings,
  useAgentSession,
  useAgentSessionChatAdapter,
  type WikiAttachmentOption,
} from '@memeloop/react-ui/agent';
import {
  ConversationBindingDialog,
  ConversationTimelineWindowController,
  getConversationBindingLabels,
  type MemeLoopMessageLabels,
  RenderedMessageContent,
  type WebMemeLoopChatAdapter,
} from '@memeloop/react-ui/chat';
import EditOutlinedIcon from '@mui/icons-material/EditOutlined';
import LibraryBooksOutlinedIcon from '@mui/icons-material/LibraryBooksOutlined';
import LinkOutlinedIcon from '@mui/icons-material/LinkOutlined';
import { Alert, Box, Button, Typography } from '@mui/material';
import { usePreferenceObservable } from '@services/preferences/hooks';
import { WindowNames } from '@services/windows/WindowProperties';
import type { TFunction } from 'i18next';
import { type ConversationMessageListProjection, extractAgentRunError, type WikiTiddlerClickData } from 'memeloop';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useShallow } from 'zustand/react/shallow';

import { defaultWorkflowSendMode } from '@services/agentInstance/workflowSettings';
import { initialChatWiki } from './agentWorkspaceActivation';
import { CompactModelSelector } from './components/CompactModelSelector';
import { ComposerSelector } from './components/ComposerSelector';
import { ExecutionTargetAutocomplete } from './components/ExecutionTargetAutocomplete';
import { GenerateConversationTitleButton } from './components/GenerateConversationTitleButton';
import { useConversationModelParameters } from './components/useConversationModelParameters';
import { useDesktopWorkflowActions } from './components/useDesktopWorkflowActions';
import { useLocationActions } from './components/useLocationActions';
import { SuspendedWikiWorkflowNotice, useWorkflowSelector } from './components/useWorkflowSelector';
import { createSecureBrowserUuid } from './createSecureBrowserUuid';
import { createDesktopAgentConversationClient } from './DesktopAgentConversationClient';
import { createDesktopFileAttachmentSource } from './DesktopAgentExecutionCoordinator';
import { createDesktopAgentInstanceClient } from './DesktopAgentInstanceClient';
import { DesktopBackgroundTasks } from './DesktopBackgroundTasks';
import { openDesktopChatLink, resolveDesktopChatLink } from './desktopChatLinks';
import { createDesktopConversationBindings } from './desktopConversationBindings';
import { createDesktopConversationTimelineClient } from './DesktopConversationTimelineClient';
import { createDesktopMessageDetailLoader } from './DesktopMessageDetailLoader';
import { createDesktopMessageReasoningLoader } from './DesktopMessageReasoningLoader';
import { createDesktopVisibleAttachmentLoader, saveDesktopAttachment } from './DesktopVisibleAttachmentLoader';
import { useConversationEditing } from './hooks/useConversationEditing';
import { useConversationWorkspace, wikiRenderer } from './hooks/useConversationWorkspace';
import { useExecutionTargets } from './hooks/useExecutionTargets';
import { useMessageHandling } from './hooks/useMessageHandling';
import type { WikiPicker } from './hooks/useRemoteLocations';
import { useRemoteTurnTools } from './hooks/useRemoteTurnTools';
import { localizeAgentRunError } from './localizeAgentRunError';
import { handleDesktopAgentErrorAction } from './openAgentRunErrorSettings';
import { openDesktopToolConversation } from './openToolConversation';
import { parseTiddlyWikiDrop } from './tiddlyWikiDrop';
import { seekDesktopToolConversation, useToolConversationNavigation } from './toolConversationNavigation';
import { useDesktopParticipants } from './useDesktopParticipants';
import { isChatTab } from './utils/tabTypeGuards';
import { desktopSendModes } from './workflowLabels';

interface DesktopAgentChatTabProps {
  tab: TabItem;
  isSplitView?: boolean;
}

const createId = createSecureBrowserUuid;

/** Keeps every shared message capability on the host locale instead of silently using Core's English defaults. */
export function createDesktopMessageLabels(t: TFunction<'agent'>): MemeLoopMessageLabels {
  return {
    attachmentAlt: t('Chat.Message.AttachmentAlt'),
    attachmentLoadFailed: t('Chat.Message.AttachmentLoadFailed'),
    openAttachment: t('Chat.Message.SaveAttachment'),
    openingAttachment: t('Chat.Message.SavingAttachment'),
    retryAttachment: t('Chat.Message.RetryAttachment'),
    attachmentOpenFailed: t('Chat.Message.AttachmentSaveFailed'),
    noDetails: t('Chat.Message.NoDetails'),
    loadDetails: t('Chat.Message.LoadDetails'),
    reloadDetails: t('Chat.Message.ReloadDetails'),
    hideDetails: t('Chat.Message.HideDetails'),
    showDetails: t('Chat.Message.ShowDetails'),
    detailTruncated: t('Chat.Message.DetailTruncated'),
    detailLoadFailed: t('Chat.Message.DetailLoadFailed'),
    exportFullMessage: t('Chat.Message.ExportFullMessage'),
    reasoning: t('Chat.Message.Reasoning'),
    thinking: t('Chat.Message.Thinking'),
    showReasoning: t('Chat.Message.ShowReasoning'),
    hideReasoning: t('Chat.Message.HideReasoning'),
    loadMoreReasoning: t('Chat.Message.LoadMoreReasoning'),
    reasoningLoadFailed: t('Chat.Message.ReasoningLoadFailed'),
    error: t('Chat.Message.Error'),
    editing: {
      edit: t('Chat.Editing.Edit'),
      input: t('Chat.Editing.Input'),
      send: t('Chat.Send'),
      discard: t('Chat.Editing.Discard'),
      saveDraft: t('Chat.Editing.SaveDraft'),
      reloadDraft: t('Chat.Editing.ReloadDraft'),
      conflict: t('Chat.Editing.Conflict'),
      previousBranch: t('Chat.Editing.PreviousBranch'),
      nextBranch: t('Chat.Editing.NextBranch'),
    },
    toolResult: t('Chat.Message.ToolResult'),
    toolCall: name => t('Chat.Message.ToolCall', { toolName: name }),
    workSteps: count => t('Chat.Message.WorkSteps', { count }),
    toolSteps: count => t('Chat.Message.ToolSteps', { count }),
    toolOutput: t('Chat.Message.ToolOutput'),
    viewParentCall: t('Chat.Message.ViewParentCall'),
    toolScript: t('Chat.Message.ToolScript'),
    directToolCalls: count => t('Chat.Message.DirectToolCalls', { count }),
    loadedToolCalls: count => t('Chat.Message.LoadedToolCalls', { count }),
    toolHistoryWindow: t('Chat.Message.ToolHistoryWindow'),
    toolHistoryFailed: t('Chat.Message.ToolHistoryFailed'),
    truncated: count => t('Chat.Message.Truncated', { count }),
    askQuestion: {
      answerPlaceholder: t('Chat.AskQuestion.AnswerPlaceholder'),
      submit: t('Chat.AskQuestion.Submit'),
      confirmSelection: t('Chat.AskQuestion.ConfirmSelection'),
      answered: t('Chat.AskQuestion.Answered'),
    },
  };
}

async function loadWikiAttachmentOptions(signal: AbortSignal): Promise<readonly WikiAttachmentOption[]> {
  signal.throwIfAborted();
  const workspaces = await window.service.workspace.getWorkspacesAsList();
  signal.throwIfAborted();
  const options: WikiAttachmentOption[] = [];
  for (const workspace of workspaces) {
    signal.throwIfAborted();
    if (!('wikiFolderLocation' in workspace) || workspace.hibernated) continue;
    const titles = await window.service.wiki.wikiOperationInServer(WikiChannel.runFilter, workspace.id, ['[!is[system]sort[title]]'])
      .catch(() => undefined);
    signal.throwIfAborted();
    if (!Array.isArray(titles)) continue;
    for (const title of titles) {
      options.push({
        id: `${workspace.id}:${title}`,
        workspaceId: workspace.id,
        workspaceName: workspace.name,
        tiddlerTitle: title,
      });
    }
  }
  return options;
}

/** Accept an answer on the selected executor; model completion is reported by the session. */
export async function resolveDesktopAskQuestion(send: ReturnType<typeof useExecutionTargets>['sendMessage'], questionId: string, answer: string): Promise<void> {
  await send(answer, undefined, undefined, {
    requestId: `ask-question:${questionId}:request`,
    turnId: `ask-question:${questionId}:turn`,
  });
}

type ActiveChatTab = IChatTab & { agentId: string };

/** Only the active executor's Wiki catalog participates in the ring. */
export function useDesktopContextSelectors(
  conversationWorkspace: WikiPicker,
  targets: Pick<ReturnType<typeof useExecutionTargets>, 'executionTargets' | 'activeExecutionTarget' | 'isReady' | 'setExecutionTarget'>,
  rings: boolean,
  disabled: boolean,
) {
  const { t } = useTranslation('agent');
  const target = targets.activeExecutionTarget;
  const owner = target.kind === 'remote'
    ? targets.executionTargets.find(item => item.value.kind === 'remote' && item.value.peerId === target.peerId)?.label ?? t('Chat.ExecutionTarget.OtherDevice')
    : t('Chat.ExecutionTarget.ThisDevice');
  const label = `${owner} · ${t('Chat.Workspace.Label')}`;
  const targetKey = target.kind === 'remote' ? `remote:${target.peerId}` : 'local';
  // A fresh conversation and a cleared override both follow the execution host.
  const workspaceOptions = useMemo(() => {
    if (conversationWorkspace.unavailable) return [];
    // A CLI host can also list a literal "default" Wiki. Pinning it and
    // following the host's configured default are distinct operations.
    const defaultLabel = t('Chat.Workspace.ExecutionDefault');
    const wikis = conversationWorkspace.workspaces.map(({ id, name }) => {
      const title = name.trim() || id;
      return { id, name: id === 'default' && title === 'default' ? defaultLabel : title };
    });
    const follow = wikis.some(wiki => wiki.name === defaultLabel) ? t('Chat.Workspace.FollowDevice') : defaultLabel;
    return [{ id: null, name: follow }, ...wikis];
  }, [conversationWorkspace.unavailable, conversationWorkspace.workspaces, t]);
  const selectedId = conversationWorkspace.pickerWorkspaceId ?? null;
  const selectedName = conversationWorkspace.loading ? undefined : workspaceOptions.find(option => option.id === selectedId)?.name;
  // MUI resets the search text when the value object changes, even if the refreshed catalog has the same Wiki.
  const selectedWiki = useMemo(() => selectedName === undefined ? null : { id: selectedId, name: selectedName }, [selectedId, selectedName]);
  const workspaceSelector = (
    <ComposerSelector<{ id: string | null; name: string }>
      key={`workspace:${targetKey}`}
      icon={<LibraryBooksOutlinedIcon />}
      label={label}
      emptyLabel={conversationWorkspace.unavailable ? t('Chat.Location.Unavailable', { device: owner }) : label}
      error={conversationWorkspace.unavailable}
      testId='conversation-workspace-select'
      options={workspaceOptions}
      value={selectedWiki}
      getOptionLabel={option => option.name}
      getOptionKey={option => `${targetKey}:${option.id === null ? 'execution-default' : `wiki:${option.id}`}`}
      loading={conversationWorkspace.loading}
      disabled={!targets.isReady || conversationWorkspace.loading || conversationWorkspace.unavailable || disabled}
      onChoose={option => {
        void conversationWorkspace.select(option?.id ?? null).catch((error: unknown) => {
          void window.service.native.log('error', 'Failed to select conversation workspace', { error });
        });
      }}
      slotProps={{ popper: { sx: { minWidth: 160, maxWidth: 'calc(100vw - 32px)' } } }}
    />
  );
  const deviceSelector = (
    <ExecutionTargetAutocomplete
      key='target'
      targets={targets.executionTargets}
      active={targets.activeExecutionTarget}
      disabled={!targets.isReady || disabled}
      onChange={targets.setExecutionTarget}
    />
  );
  return rings ? [deviceSelector, workspaceSelector] : [workspaceSelector, deviceSelector];
}

function DesktopAgentChatSession({ tab, isSplitView }: { tab: ActiveChatTab; isSplitView?: boolean }) {
  const conversationClient = useMemo(createDesktopAgentConversationClient, []);
  const instanceClient = useMemo(createDesktopAgentInstanceClient, []);
  const timelineClient = useMemo(createDesktopConversationTimelineClient, []);
  const sessionViewModel = useMemo(() =>
    new DesktopAgentSessionViewModel({
      agentInstanceClient: instanceClient,
      conversationClient,
      timelineClient,
    }), [conversationClient, instanceClient, tab.agentId, timelineClient]);

  useEffect(() => {
    const release = sessionViewModel.acquire();
    void sessionViewModel.start({ agentId: tab.agentId, conversationId: tab.agentId });
    return release;
  }, [sessionViewModel, tab.agentId]);

  return (
    <AgentSessionProvider controller={sessionViewModel}>
      <DesktopAgentChatView
        tab={tab}
        isSplitView={isSplitView}
        instanceClient={instanceClient}
        timelineController={sessionViewModel.timelineController}
      />
    </AgentSessionProvider>
  );
}

function DesktopAgentChatView({
  tab,
  isSplitView,
  instanceClient,
  timelineController,
}: {
  tab: ActiveChatTab;
  isSplitView?: boolean;
  instanceClient: ReturnType<typeof createDesktopAgentInstanceClient>;
  timelineController: ConversationTimelineWindowController;
}) {
  const { t, i18n } = useTranslation('agent');
  const preferences = usePreferenceObservable();
  const [bindingsOpen, setBindingsOpen] = useState(false);
  const { snapshot, controller } = useAgentSession();
  const [messageFocusRequest, setMessageFocusRequest] = useState<{ messageId: string; requestId: string }>();
  const navigation = useToolConversationNavigation(state => state.pending[tab.agentId]);
  const navigationRevision = useRef(snapshot.revision);
  navigationRevision.current = snapshot.revision;
  const navigationReady = !snapshot.loading && snapshot.agent?.id === tab.agentId && Boolean(snapshot.revision);
  useEffect(() => {
    const revision = navigationRevision.current;
    if (!navigation || !navigationReady || !revision) return;
    const abort = new AbortController();
    void seekDesktopToolConversation(controller, navigation, revision, abort.signal).then(() => {
      setMessageFocusRequest({ messageId: navigation.messageId, requestId: navigation.requestId });
      useToolConversationNavigation.getState().consume(navigation);
    }).catch((error: unknown) => {
      if (abort.signal.aborted) return;
      useToolConversationNavigation.getState().consume(navigation);
      void window.service.native.log('error', 'Failed to locate tool conversation message', { error, conversationId: tab.agentId });
    });
    return () => {
      abort.abort();
    };
  }, [controller, navigation, navigationReady, tab.agentId]);
  const { participants, composerDraft } = useDesktopParticipants(tab.agentId, snapshot.agent, snapshot.messages);
  useEffect(() => {
    if (!snapshot.error) return;
    void window.service.native.log('error', 'MemeLoop agent session failed', {
      agentId: tab.agentId,
      error: snapshot.error,
    });
  }, [snapshot.error, tab.agentId]);
  const detailLoader = useMemo(createDesktopMessageDetailLoader, []);
  const reasoningLoader = useMemo(createDesktopMessageReasoningLoader, []);
  const visibleAttachmentLoader = useMemo(createDesktopVisibleAttachmentLoader, []);
  const conversationMentions = useMemo(() => ({
    createRequestId: createId,
    search: async ({ query, limit, signal }: { query: string; limit: number; signal: AbortSignal }) => {
      signal.throwIfAborted();
      const results = await window.service.agentInstance.searchMentionableConversations(query, limit);
      signal.throwIfAborted();
      return results;
    },
    deliver: (input: { requestId: string; sourceConversationId: string; recipientConversationIds: readonly string[]; text: string }) =>
      window.service.agentInstance.deliverConversationMention(input),
  }), [createId]);
  const baseAdapter = useAgentSessionChatAdapter({
    conversationMentions,
    conversationId: tab.agentId,
    timelineController,
    createId,
    loadMessageDetail: detailLoader,
    loadMessageReasoning: reasoningLoader,
    onError: (error, operation) => {
      void window.service.native.log('error', 'MemeLoop chat operation failed', { operation, error });
    },
  });
  const {
    selectedFile,
    handleFileSelect,
    handleClearFile,
    selectedWikiTiddlers,
    handleWikiTiddlerSelect,
    handleRemoveWikiTiddler,
    handleAttachmentsSelect,
    clearAttachments,
  } = useMessageHandling();

  const targets = useExecutionTargets(snapshot.agent);
  const remoteTools = useRemoteTurnTools(baseAdapter.messages, targets.locationTarget.localPeerId, detailLoader);
  const editing = useConversationEditing(tab, snapshot.messages, baseAdapter.timeline, snapshot.revision, targets.isRunning || baseAdapter.isRunning);
  // Capture once: acknowledging the initial message must not restart the selection hook.
  const [sourceWikiId] = useState(() => initialChatWiki(tab, useTabStore.getState().tabs));
  const conversationWorkspace = useConversationWorkspace(tab.agentId, sourceWikiId);
  const composerDisabled = conversationWorkspace.loading || !targets.isReady || targets.isRunning || baseAdapter.isRunning;
  const locations = useLocationActions(tab.agentId, conversationWorkspace, targets.locationTarget, composerDisabled);
  const owner = locations.wikiBinding?.nodeId ?? targets.locationTarget.peerId;
  const renderingPeer = owner === targets.locationTarget.localPeerId ? undefined : owner;
  const renderingWiki = locations.wikiBinding?.workspaceId ?? 'default';
  const renderHtml = useMemo(() => {
    if (!targets.isReady || !locations.locationsReady || conversationWorkspace.loading) return undefined;
    return renderingPeer ? wikiRenderer(renderingPeer, renderingWiki) : conversationWorkspace.renderHtml;
  }, [conversationWorkspace.loading, conversationWorkspace.renderHtml, locations.locationsReady, renderingPeer, renderingWiki, targets.isReady]);
  const { waitForSave: waitForLocal } = conversationWorkspace;
  const { waitForSave: waitForRemote } = locations;
  const waitForSave = useCallback(async () => {
    await Promise.all([waitForLocal(), waitForRemote()]);
  }, [waitForLocal, waitForRemote]);
  const sendMessage = useCallback<typeof targets.sendMessage>(async (...arguments_) => {
    await waitForSave();
    return targets.sendMessage(...arguments_);
  }, [targets.sendMessage, waitForSave]);
  const acknowledgeInitialMessage = useTabStore(useShallow(state => state.acknowledgeInitialMessage));
  const submittedInitialMessageReference = useRef<string | undefined>(undefined);
  const [initialFailed, setInitialFailed] = useState(false);
  const [initialAccepted, setInitialAccepted] = useState(false);
  const [initialAttempt, setInitialAttempt] = useState(0);

  useEffect(() => {
    if (conversationWorkspace.loading || !targets.isReady || targets.isRunning || !tab.initialMessage) return;
    const identity = `${tab.id}:${tab.agentId}`;
    if (submittedInitialMessageReference.current === identity) return;
    submittedInitialMessageReference.current = identity;
    setInitialFailed(false);
    const requestId = `initial:${tab.id}:${tab.agentId}:request`;
    const turnId = `initial:${tab.id}:${tab.agentId}:turn`;
    void sendMessage(tab.initialMessage, undefined, tab.initialWikiTiddlers, {
      requestId,
      turnId,
      onAccepted: async () => {
        setInitialAccepted(true);
        await acknowledgeInitialMessage(tab.id, tab.agentId, tab.initialMessage!);
      },
    }).then(async () => {
      if (!await acknowledgeInitialMessage(tab.id, tab.agentId, tab.initialMessage!)) setInitialFailed(true);
    }).catch((error: unknown) => {
      setInitialFailed(true);
      void window.service.native.log('error', 'Failed to submit pending initial MemeLoop message', {
        tabId: tab.id,
        agentId: tab.agentId,
        requestId,
        error,
      });
    });
  }, [
    acknowledgeInitialMessage,
    conversationWorkspace.loading,
    initialAttempt,
    sendMessage,
    tab.agentId,
    tab.id,
    tab.initialMessage,
    tab.initialWikiTiddlers,
    targets.isReady,
    targets.isRunning,
  ]);

  useEffect(() => {
    if (!tab.initialMessage || !snapshot.messages.some(message => message.messageId === `initial:${tab.id}:${tab.agentId}:turn`)) return;
    void acknowledgeInitialMessage(tab.id, tab.agentId, tab.initialMessage).catch((error: unknown) => {
      void window.service.native.log('warn', 'Pending branch acknowledgment will retry after reload', { error });
    });
  }, [acknowledgeInitialMessage, snapshot.messages, tab.agentId, tab.id, tab.initialMessage]);

  const adapter = useMemo((): WebMemeLoopChatAdapter => ({
    ...baseAdapter,
    messages: remoteTools.messages,
    loadMessageDetail: remoteTools.detail,
    messageFocusRequest,
    participants,
    composerDraft,
    onOpenToolConversation: openDesktopToolConversation,
    loadVisibleAttachments: visibleAttachmentLoader,
    openAttachment: saveDesktopAttachment,
    // The desktop toolbar owns target selection; don't also mount the shell's toggle group.
    activeExecutionTarget: targets.activeExecutionTarget,
    isRunning: targets.isRunning || baseAdapter.isRunning,
    runningStatus: targets.runningStatus ?? (snapshot.agent?.status.progress || t('Chat.RunStatus.Working')),
    editing,
    error: targets.error ?? baseAdapter.error,
    cancel: targets.isRunning ? targets.cancelSelectedTarget : baseAdapter.cancel,
    sendMessage: async input => {
      const attachment = input.file ? createDesktopFileAttachmentSource(input.file) : undefined;
      await sendMessage(input.text, attachment, input.wikiTiddlers, { sendMode: input.sendMode });
      clearAttachments();
    },
    canContinue: Boolean(baseAdapter.canContinue && targets.isReady && !targets.isRunning),
    continueConversation: async () => {
      const turnId = snapshot.continuationTurnId;
      if (!turnId) throw new Error('conversation_continue_unavailable');
      await waitForSave();
      await targets.continueConversation(turnId);
    },
    deleteTurn: targets.deleteTurn,
    retryTurn: async turnId => {
      await waitForSave();
      await targets.retryTurn(turnId);
    },
    resolveAskQuestion: targets.isReady ? (questionId, answer) => resolveDesktopAskQuestion(sendMessage, questionId, answer) : undefined,
  }), [
    baseAdapter,
    remoteTools.messages,
    remoteTools.detail,
    clearAttachments,
    composerDraft,
    messageFocusRequest,
    participants,
    editing,
    sendMessage,
    snapshot.agent?.status.progress,
    snapshot.continuationTurnId,
    t,
    tab.agentId,
    targets,
    visibleAttachmentLoader,
    waitForSave,
  ]);

  const resolveErrorPresentation = useCallback((value: Error | ConversationMessageListProjection): AgentChatErrorPresentation | null => {
    const runError = value instanceof Error
      ? extractAgentRunError(value)
      : extractAgentRunError(value.metadata?.agentRunError);
    if (!runError) return null;
    return {
      title: runError.settingTarget === undefined ? t('Chat.Message.Error') : t('Chat.ConfigError.Title'),
      message: localizeAgentRunError(runError, t),
      diagnosticId: runError.diagnosticId,
      settingTarget: runError.settingTarget,
      ...(runError.settingTarget === undefined
        ? {}
        : {
          actionLabel: t('Chat.ConfigError.GoToSettings'),
          actionId: 'open-agent-run-setting',
        }),
    };
  }, [t]);

  const chatWorkspaceId = conversationWorkspace.selectedWorkspace?.id;
  const messageLinks = useMemo(() => ({
    resolve: (href: string) => resolveDesktopChatLink(href, chatWorkspaceId),
    open: openDesktopChatLink,
  }), [chatWorkspaceId]);
  const handleWikiTiddlerClick = useCallback((tiddler: WikiTiddlerClickData) => {
    openDesktopChatLink(getTiddlerDeepLink(tiddler.workspaceId, tiddler.tiddlerTitle));
  }, []);

  const resolveDroppedWikiTiddlers = useCallback(async (drop: Parameters<typeof parseTiddlyWikiDrop>[0]) => {
    const sourceWikiId = await window.service.workspaceView.getActiveWikiWorkspaceId();
    const sourceWiki = conversationWorkspace.workspaces.find(workspace => workspace.id === sourceWikiId);
    const workspace = sourceWiki ?? conversationWorkspace.selectedWorkspace;
    return workspace ? parseTiddlyWikiDrop(drop, workspace.name) : [];
  }, [conversationWorkspace.selectedWorkspace, conversationWorkspace.workspaces]);
  const timeFormatter = useMemo(
    () => new Intl.DateTimeFormat(i18n.language, { dateStyle: 'short', timeStyle: 'short' }),
    [i18n.language],
  );
  const activeAgentDefinitionId = snapshot.agent?.agentDefId ?? tab.agentDefId ?? tab.agentId;
  const peerId = targets.activeExecutionTarget.kind === 'remote' ? targets.activeExecutionTarget.peerId : undefined;
  const modelConfig = useAIConfigManagement({
    agentId: tab.agentId,
    agentDefId: activeAgentDefinitionId,
    snapshotModel: snapshot.agent?.modelConfig,
    executionPeerId: peerId,
    devices: targets.devices,
  });
  const modelParameters = useConversationModelParameters(modelConfig, adapter.isRunning);
  const workflow = useDesktopWorkflowActions(tab.agentId, activeAgentDefinitionId, resolveErrorPresentation, peerId, conversationWorkspace.selectedWorkspace);
  const capabilities = workflow.workflow;
  const chatAdapter = useMemo((): WebMemeLoopChatAdapter => ({
    ...adapter,
    sendModes: desktopSendModes(capabilities.sendModes, capabilities.workflowId, t),
    defaultSendMode: capabilities.workflowId && preferences
      ? defaultWorkflowSendMode(capabilities, preferences.agentWorkflowSettings[capabilities.workflowId])
      : capabilities.defaultSendMode,
  }), [adapter, capabilities, preferences, t]);
  const bindingLabels = getConversationBindingLabels(i18n.language);
  const bindingPort = useMemo(() => createDesktopConversationBindings(chatWorkspaceId), [chatWorkspaceId]);
  const openPrompt = (inputText: string, initialBaseMode: 'preview' | 'edit') => {
    void window.service.window.open(WindowNames.promptPreview, {
      tabId: tab.id,
      agentId: tab.agentId,
      agentDefinitionId: activeAgentDefinitionId,
      inputText,
      initialBaseMode,
    }).catch((error: unknown) => {
      void window.service.native.log('error', 'Failed to open prompt workspace window', { error });
    });
  };
  const [wikiOpenFailed, setWikiOpenFailed] = useState(false);
  const actions: ComposerAction[] = [
    {
      id: 'open-conversation-wiki',
      label: t('Chat.WikiReader.Open'),
      icon: <LibraryBooksOutlinedIcon fontSize='small' />,
      disabled: !renderHtml,
      run: async () => {
        setWikiOpenFailed(false);
        try {
          await waitForSave();
          const { wiki, resources } = await window.service.agentInstance.getConversationLocations(tab.agentId);
          const nodeId = wiki?.nodeId ?? targets.locationTarget.peerId ?? targets.locationTarget.localPeerId;
          const peerId = nodeId === targets.locationTarget.localPeerId ? undefined : nodeId;
          const workspaceId = wiki?.workspaceId ?? 'default';
          const name = resources?.find(item => item.type === 'wiki' && item.nodeId === nodeId && item.workspaceId === workspaceId)?.name;
          const title = workspaceId === 'default'
            ? t('Chat.WikiReader.Default')
            : name || (!peerId && conversationWorkspace.workspaces.find(item => item.id === workspaceId)?.name) || workspaceId;
          await window.service.agentBrowser.openWikiTab(tab.id, { conversationId: tab.agentId, workspaceId, peerId, title });
        } catch (error) {
          setWikiOpenFailed(true);
          void window.service.native.log('warn', 'Failed to open Wiki tab', { error });
        }
      },
    },
    ...locations.actions,
    ...workflow.actions,
    ...(modelParameters.action ? [modelParameters.action] : []),
    {
      id: 'prompt-edit-action',
      label: t('Prompt.Edit'),
      description: t('Prompt.EditDescription'),
      icon: <EditOutlinedIcon fontSize='small' />,
      run: draft => {
        openPrompt(draft, 'edit');
      },
    },
    {
      id: 'bind-conversation-entries',
      label: bindingLabels.title,
      description: bindingLabels.description,
      icon: <LinkOutlinedIcon fontSize='small' />,
      run: () => {
        setBindingsOpen(true);
      },
    },
  ];
  const rings = preferences?.agentSelectorStyle === 'rings';
  const workflowSelector = useWorkflowSelector({
    tabId: tab.id,
    conversationId: tab.agentId,
    definitionId: targets.isReady && !peerId && !conversationWorkspace.loading ? snapshot.agent?.agentDefId : undefined,
    workspaceId: chatWorkspaceId,
    workspaceName: conversationWorkspace.selectedWorkspace?.name,
    disabled: adapter.isRunning,
  });
  const contextSelectors = useDesktopContextSelectors(locations.picker, targets, rings, adapter.isRunning);
  const selectors = [
    <CompactModelSelector key='model' configManagement={modelConfig} shortcuts={preferences?.sharedModelShortcuts} disabled={adapter.isRunning} />,
    ...(rings ? modelParameters.selectors : []),
    ...(workflowSelector ? [workflowSelector] : []),
    ...contextSelectors,
  ];
  return (
    <Box sx={{ display: 'flex', flexDirection: 'column', flex: 1, minWidth: 0, minHeight: 0, position: 'relative' }}>
      {wikiOpenFailed && (
        <Alert
          severity='warning'
          onClose={() => {
            setWikiOpenFailed(false);
          }}
        >
          {t('Chat.WikiReader.Failed')}
        </Alert>
      )}
      {modelConfig.error?.operation === 'update' && !modelParameters.dialog && (
        <Alert severity='error' onClose={modelConfig.clearError}>{t('Preference.FailedToUpdateAIConfig')}</Alert>
      )}
      {initialFailed && tab.initialMessage && (
        <Alert severity='error' data-testid='pending-branch-error'>
          <Typography>{t('Chat.Editing.PendingFailed')}</Typography>
          <Typography sx={{ whiteSpace: 'pre-wrap', maxHeight: 160, overflow: 'auto' }}>{tab.initialMessage}</Typography>
          {(!initialAccepted || !tab.initialEditSource) && (
            <Button
              onClick={() => {
                submittedInitialMessageReference.current = undefined;
                setInitialAttempt(value => value + 1);
              }}
            >
              {t('Chat.Actions.Retry')}
            </Button>
          )}
          {tab.initialEditSource && (
            <Button
              onClick={() => {
                void editing.switchBranch(tab.initialEditSource!.conversationId, tab.initialEditSource!.messageId);
              }}
            >
              {t('Chat.Editing.PreviousBranch')}
            </Button>
          )}
        </Alert>
      )}
      {locations.notice}
      {peerId && (
        <SuspendedWikiWorkflowNotice
          key={`${tab.agentId}:${activeAgentDefinitionId}:${chatWorkspaceId ?? ''}`}
          conversationId={tab.agentId}
          definitionId={activeAgentDefinitionId}
        />
      )}
      <AgentChatShell
        adapter={chatAdapter}
        messageLinks={messageLinks}
        header={{
          title: snapshot.agent?.name || tab.title,
          navigation: isSplitView ? undefined : <TabListDropdown />,
          actions: (
            <>
              {targets.isReady && (
                <DesktopBackgroundTasks
                  key={`${tab.agentId}:${peerId ?? ''}`}
                  conversationId={tab.agentId}
                  locale={i18n.language}
                  source={targets.executionTargets.find(({ value }) => value.kind === 'remote' ? value.peerId === peerId : !peerId)?.label}
                />
              )}
              <GenerateConversationTitleButton
                key={tab.agentId}
                conversationId={tab.agentId}
                disabled={!((baseAdapter.timeline?.totalTurns ?? 0) > 0 || snapshot.messages.some(message => message.role === 'user'))}
              />
            </>
          ),
          editTitleLabel: t('Agent.EditTitle'),
          onTitleChange: async name => {
            await instanceClient.updateAgent(tab.agentId, { name });
          },
        }}
        toolbar={{
          primary: rings
            ? (
              <SelectorRings disabled={adapter.isRunning} labels={{ selectorRings: t('Preference.SelectorRings'), close: t('ContextMenu.Close') }}>
                {selectors}
              </SelectorRings>
            )
            : undefined,
          secondary: rings ? undefined : selectors,
          loading: adapter.isLoading,
          status: snapshot.agent?.status.progress
            ? <Typography variant='caption' noWrap sx={rings ? { maxWidth: '20cqi' } : undefined}>{snapshot.agent.status.progress}</Typography>
            : undefined,
        }}
        attachmentSelector={{
          actions,
          loadOptions: loadWikiAttachmentOptions,
          labels: {
            addAttachment: t('Chat.ComposerActions.Label'),
            addFile: t('Agent.Attachment.AddImage'),
            searchPlaceholder: t('Chat.ComposerActions.Search'),
            noOptions: t('Agent.Attachment.NoOptions'),
          },
        }}
        dialogs={
          <>
            {locations.dialog}
            {workflow.dialog}
            {modelParameters.dialog}
            {bindingsOpen && (
              <ConversationBindingDialog
                open
                conversationId={tab.agentId}
                locale={i18n.language}
                port={bindingPort}
                onClose={() => {
                  setBindingsOpen(false);
                }}
              />
            )}
          </>
        }
        resolveErrorPresentation={resolveErrorPresentation}
        renderMessageContent={(message, isUser, isStreaming) => (
          <>
            {!isStreaming && !isUser && remoteTools.disclosure(message)}
            <RenderedMessageContent
              message={message}
              isUser={isUser}
              isStreaming={isStreaming}
              preferredFormat={preferences?.agentMessageFormat ?? 'wikitext'}
              renderHtml={renderHtml}
              wikiRevision={renderingPeer ? undefined : conversationWorkspace.wikiRevision}
              messageLabels={createDesktopMessageLabels(t)}
              onRenderError={error => {
                void window.service.native.log('warn', 'Chat message render error', { error });
              }}
              labels={{
                document: t('Chat.Rendering.Document'),
              }}
            />
          </>
        )}
        genericErrorPresentation={{
          title: t('Chat.Message.Error'),
          message: t('Chat.GenericError'),
        }}
        onErrorAction={handleDesktopAgentErrorAction}
        selectedFile={selectedFile}
        selectedWikiTiddlers={selectedWikiTiddlers}
        onFileSelect={handleFileSelect}
        onWikiTiddlerSelect={handleWikiTiddlerSelect}
        onAttachmentsSelect={handleAttachmentsSelect}
        onClearFile={handleClearFile}
        onClearAttachments={clearAttachments}
        onRemoveWikiTiddler={handleRemoveWikiTiddler}
        resolveDroppedWikiTiddlers={resolveDroppedWikiTiddlers}
        onWikiTiddlerClick={handleWikiTiddlerClick}
        disabled={composerDisabled}
        placeholder={t('Agent.StartConversation')}
        loadingMessage={t('Agent.LoadingChat')}
        emptyMessage={t('Agent.StartConversation')}
        operationErrorMessage={t('Chat.OperationError')}
        timelineLabels={{
          navigation: t('Chat.Timeline.Navigation'),
          turn: (index, total) => t('Chat.Timeline.Turn', { index, total }),
          message: (index, total, role) =>
            t('Chat.Timeline.Message', {
              index,
              total,
              role: role === 'user' ? t('Chat.Actions.User') : t('Chat.Actions.Agent'),
            }),
          compacted: count => t('Chat.Timeline.Compacted', { count }),
          seek: t('Chat.Timeline.Seek'),
          close: t('Chat.Timeline.Close'),
          newMessages: count => t('Chat.Timeline.NewMessages', { count }),
          backToLatest: t('Chat.Timeline.BackToLatest'),
          alternatives: count => t('Chat.Editing.Alternatives', { count }),
        }}
        formatTimelineTimestamp={timestamp => timeFormatter.format(new Date(timestamp))}
        actionLabels={{
          retry: t('Chat.Actions.Retry'),
          deleteTurn: t('Chat.Actions.DeleteTurn'),
          copy: t('Chat.Actions.Copy'),
          copyPreview: t('Chat.Actions.CopyPreview'),
          copyAll: t('Chat.Actions.CopyAll'),
          user: t('Chat.Actions.User'),
          agent: t('Chat.Actions.Agent'),
        }}
        composerLabels={{
          input: t('Chat.InputPlaceholder'),
          send: t('Chat.Send'),
          sendMode: t('Workflow.SendOptions'),
          continueConversation: t('Chat.Continue'),
          cancel: t('Chat.Cancel'),
          addFile: t('Agent.Attachment.AddImage'),
          removeFile: name => t('Chat.Attachment.RemoveFile', { name }),
          removeTiddler: (workspaceName, title) => t('Chat.Attachment.RemoveTiddler', { workspaceName, title }),
        }}
        messageLabels={createDesktopMessageLabels(t)}
      />
    </Box>
  );
}

export const DesktopAgentChatTab: React.FC<DesktopAgentChatTabProps> = ({ tab, isSplitView }) => {
  const { t } = useTranslation('agent');
  if (!isChatTab(tab) || !tab.agentId) {
    return (
      <Box sx={{ p: 2, textAlign: 'center' }}>
        <Typography color='error'>{t('Agent.InvalidTabType')}</Typography>
      </Box>
    );
  }
  return <DesktopAgentChatSession key={tab.agentId} tab={tab as ActiveChatTab} isSplitView={isSplitView} />;
};
