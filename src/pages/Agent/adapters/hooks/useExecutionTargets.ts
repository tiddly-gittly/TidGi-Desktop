import type { AgentExecutionTarget } from '@memeloop/react-ui/chat';
import type { AgentAttachmentInput, AgentRuntimeView, Device, RemoteAgentExecutionSnapshot, RemoteAgentExecutionTarget, WikiTiddlerAttachment } from 'memeloop';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { getDesktopExecutionRuntime } from '../desktopExecutionRuntime';

const LOCAL_EXECUTION_TARGET = Object.freeze({ kind: 'local' } as const satisfies RemoteAgentExecutionTarget);

type ExecutionRuntime = Awaited<ReturnType<typeof getDesktopExecutionRuntime>>;

function useRunningStatus(runtime: ExecutionRuntime | undefined, snapshot: RemoteAgentExecutionSnapshot | undefined) {
  const { t } = useTranslation('agent');
  const [now, setNow] = useState(Date.now);
  const active = isExecutionInProgress(snapshot);
  useEffect(() => {
    if (!active) return;
    // A slow status RPC must not freeze the clock. No network work on this timer.
    setNow(Date.now());
    const timer = window.setInterval(() => {
      setNow(Date.now());
    }, 1000);
    return () => {
      window.clearInterval(timer);
    };
  }, [active, snapshot?.conversationId]);

  if (!active || !snapshot || snapshot.operation === 'delete') return;
  const run = runtime?.coordinator.getRunProgress(snapshot.conversationId, snapshot.target ?? LOCAL_EXECUTION_TARGET);
  const seconds = Math.max(0, Math.floor((now - (run?.startedAt ?? snapshot.updatedAt)) / 1000));
  const elapsed = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
  let label = t('Chat.RunStatus.Working');
  if (snapshot.status === 'cancelling') label = t('Chat.RunStatus.Cancelling');
  else if (run?.phase === 'tool') label = t('Chat.RunStatus.Tool');
  else if (run?.phase === 'generating') label = t('Chat.RunStatus.Generating');
  else if (run?.phase === 'waiting') label = t('Chat.RunStatus.Waiting');
  else if (run?.state === 'queued' || run?.state === 'accepted' || (!run && snapshot.status === 'queued')) label = t('Chat.RunStatus.Queued');
  const usage = run?.outputTokens === undefined ? '' : ` · ${t('Chat.RunStatus.OutputTokens', { tokens: run.outputTokens })}`;
  return `${label} · ${elapsed}${usage}`;
}

// Snapshot the origin's choice before the coordinator synchronizes conversation metadata.
function remoteModel(context: { snapshot: RemoteAgentExecutionSnapshot; agent: AgentRuntimeView }) {
  return context.snapshot.target?.kind === 'remote'
    ? window.service.agentInstance.pinConversationModelConfig(context.agent.id)
    : undefined;
}

interface SendExecutionMessageOptions {
  sendMode?: string;
  requestId?: string;
  turnId?: string;
  onAccepted?: () => void | Promise<void>;
}

/** Wiki tabs use the same paired device names and reachability without starting a chat coordinator. */
export function useDeviceDirectory(localPeerId?: string, remotePeerId?: string) {
  const { t } = useTranslation('agent');
  const [devices, setDevices] = useState<Device[]>([]);
  useEffect(() => {
    if (!localPeerId) return;
    const subscription = window.observables.deviceNetwork.devices$.subscribe(devices => {
      setDevices(devices.filter(device => device.peerId !== localPeerId));
    });
    return () => {
      subscription.unsubscribe();
    };
  }, [localPeerId]);
  const peers = devices.filter(device => device.trusted && device.capabilities.agentLoop)
    .map(device => ({ peerId: device.peerId, offline: device.reachability.state === 'offline' }));
  const locationTarget = {
    peers,
    localPeerId,
    peerId: remotePeerId,
    offline: !!remotePeerId && !peers.some(peer => peer.peerId === remotePeerId && !peer.offline),
    deviceName: (id?: string) => {
      if (!id || id === localPeerId) return t('Chat.ExecutionTarget.ThisDevice');
      return devices.find(device => device.peerId === id)?.displayName || `${t('Chat.ExecutionTarget.OtherDevice')} · ${id.slice(-8)}`;
    },
  };
  return { devices, locationTarget };
}

/** Owns device discovery and delegates every mutation to Core's coordinator. */
export function useExecutionTargets(agent: AgentRuntimeView | null) {
  const { t } = useTranslation('agent');
  const [runtime, setRuntime] = useState<ExecutionRuntime>();
  const [observedSnapshot, setObservedSnapshot] = useState<RemoteAgentExecutionSnapshot>();
  const [initializationError, setInitializationError] = useState<Error>();
  const agentId = agent?.id;
  const executionPeerId = agent?.executionPeerId;
  const executionSnapshot = observedSnapshot?.conversationId === agentId ? observedSnapshot : undefined;
  const running = isExecutionInProgress(executionSnapshot);
  const runningStatus = useRunningStatus(runtime, executionSnapshot);
  const activeExecutionTarget = executionSnapshot?.target ?? LOCAL_EXECUTION_TARGET;
  const { devices, locationTarget } = useDeviceDirectory(runtime?.peerId, activeExecutionTarget.kind === 'remote' ? activeExecutionTarget.peerId : undefined);

  useEffect(() => {
    let subscribed = true;
    void getDesktopExecutionRuntime().then(settled => {
      if (subscribed) setRuntime(settled);
    }, (error: unknown) => {
      if (subscribed) setInitializationError(error instanceof Error ? error : new Error(String(error)));
    });
    return () => {
      subscribed = false;
    };
  }, []);

  useEffect(() => {
    if (!runtime || !agentId) return;
    const snapshot = runtime.coordinator.getSnapshot(agentId);
    if (executionPeerId && !running && !isExecutionInProgress(snapshot)) {
      const target: RemoteAgentExecutionTarget = executionPeerId === runtime.peerId ? LOCAL_EXECUTION_TARGET : { kind: 'remote', peerId: executionPeerId };
      if (!executionTargetsEqual(target, snapshot.target ?? LOCAL_EXECUTION_TARGET)) runtime.coordinator.switchTarget(agentId, target);
    }
    setObservedSnapshot(runtime.coordinator.getSnapshot(agentId));
    return runtime.coordinator.subscribe(snapshot => {
      if (snapshot.conversationId === agentId) setObservedSnapshot(snapshot);
    });
  }, [agentId, executionPeerId, running, runtime]);

  const executionTargets = useMemo<AgentExecutionTarget[]>(() => {
    const targets: AgentExecutionTarget[] = [{
      value: LOCAL_EXECUTION_TARGET,
      label: t('Chat.ExecutionTarget.ThisDevice'),
      description: t('Chat.ExecutionTarget.RunOnThisDesktop'),
    }];
    for (const device of devices) {
      if (!device.trusted || !device.capabilities.agentLoop) continue;
      targets.push({
        value: { kind: 'remote', peerId: device.peerId },
        label: device.displayName,
        description: t('Chat.ExecutionTarget.RemoteDeviceDescription', {
          platform: t(`Chat.ExecutionTarget.Platform.${device.platform}`),
          reachability: t(`Chat.ExecutionTarget.Reachability.${device.reachability.state}`),
        }),
      });
    }
    if (activeExecutionTarget.kind === 'remote' && !targets.some(target => executionTargetsEqual(target.value, activeExecutionTarget))) {
      const host = devices.find(device => device.peerId === activeExecutionTarget.peerId);
      targets.push({
        value: activeExecutionTarget,
        label: host?.displayName || t('Chat.ExecutionTarget.OtherDevice'),
        disabled: true,
      });
    }
    return targets;
  }, [activeExecutionTarget, devices, t]);

  const requireExecutionContext = useCallback(() => {
    if (!agent?.id || !agent.agentDefId || !runtime) throw new Error(t('Chat.ExecutionTarget.NoActiveAgent'));
    return { agent, ...runtime, snapshot: runtime.coordinator.getSnapshot(agent.id) };
  }, [agent, runtime, t]);

  const sendMessage = useCallback(async (
    message: string,
    attachment?: AgentAttachmentInput,
    wikiTiddlers?: readonly WikiTiddlerAttachment[],
    options?: SendExecutionMessageOptions,
  ) => {
    const context = requireExecutionContext();
    if (!context.agent.executionPeerId) {
      const target = context.snapshot.target;
      await window.service.agentInstance.setConversationExecutionPeer(context.agent.id, target?.kind === 'remote' ? target.peerId : context.peerId);
    }
    const provenance = context.coordinator.prepareProvenance({
      conversationId: context.agent.id,
      definitionId: context.agent.agentDefId,
      ...(options?.requestId === undefined ? {} : { requestId: options.requestId }),
      ...(options?.turnId === undefined ? {} : { turnId: options.turnId }),
    });
    // The coordinator keeps polling for errors and cancellation after the
    // execution host has durably accepted the draft.
    const accepted = Promise.withResolvers<undefined>();
    context.acceptedCallbacks.set(provenance.requestId, async () => {
      await options?.onAccepted?.();
      accepted.resolve(undefined);
    });
    try {
      const completion = context.coordinator.execute({
        target: context.snapshot.target ?? LOCAL_EXECUTION_TARGET,
        modelConfig: await remoteModel(context),
        provenance,
        message,
        ...(options?.sendMode === undefined ? {} : { sendMode: options.sendMode }),
        ...(attachment === undefined ? {} : { attachment }),
        ...(wikiTiddlers === undefined ? {} : { wikiTiddlers }),
      });
      await Promise.race([accepted.promise, completion]);
    } finally {
      context.acceptedCallbacks.delete(provenance.requestId);
    }
  }, [requireExecutionContext]);

  const cancelSelectedTarget = useCallback(async () => {
    const context = requireExecutionContext();
    const provenance = context.snapshot.provenance ?? context.coordinator.prepareProvenance({
      conversationId: context.agent.id,
      definitionId: context.agent.agentDefId,
    });
    await context.coordinator.cancel({
      target: context.snapshot.target ?? LOCAL_EXECUTION_TARGET,
      provenance,
    });
  }, [requireExecutionContext]);

  const deleteTurn = useCallback(async (turnId: string) => {
    const context = requireExecutionContext();
    await context.coordinator.delete({
      target: context.snapshot.target ?? LOCAL_EXECUTION_TARGET,
      provenance: context.coordinator.prepareProvenance({
        conversationId: context.agent.id,
        definitionId: context.agent.agentDefId,
        turnId,
      }),
    });
  }, [requireExecutionContext]);

  const continueConversation = useCallback(async (turnId: string) => {
    const context = requireExecutionContext();
    await context.coordinator.continueConversation({
      target: context.snapshot.target ?? LOCAL_EXECUTION_TARGET,
      modelConfig: await remoteModel(context),
      provenance: context.coordinator.prepareProvenance({ conversationId: context.agent.id, definitionId: context.agent.agentDefId, turnId }),
    });
  }, [requireExecutionContext]);

  const retryTurn = useCallback(async (sourceTurnId: string) => {
    const context = requireExecutionContext();
    await context.coordinator.retry({
      target: context.snapshot.target ?? LOCAL_EXECUTION_TARGET,
      modelConfig: await remoteModel(context),
      provenance: context.coordinator.prepareProvenance({
        conversationId: context.agent.id,
        definitionId: context.agent.agentDefId,
      }),
      sourceTurnId,
    });
  }, [requireExecutionContext]);

  const setExecutionTarget = useCallback(async (target: RemoteAgentExecutionTarget) => {
    const context = requireExecutionContext();
    const { snapshot } = context;
    if (!isExecutionInProgress(snapshot) && !executionTargetsEqual(target, snapshot.target ?? LOCAL_EXECUTION_TARGET)) {
      await window.service.agentInstance.setConversationExecutionPeer(context.agent.id, target.kind === 'remote' ? target.peerId : context.peerId);
      const current = context.coordinator.getSnapshot(context.agent.id);
      if (!isExecutionInProgress(current) && !executionTargetsEqual(target, current.target ?? LOCAL_EXECUTION_TARGET)) {
        context.coordinator.switchTarget(context.agent.id, target);
      }
    }
  }, [requireExecutionContext]);

  return {
    activeExecutionTarget,
    devices,
    locationTarget,
    cancelSelectedTarget,
    continueConversation,
    deleteTurn,
    error: executionSnapshot?.error ?? initializationError,
    executionSnapshot,
    executionTargets,
    isRunning: running,
    runningStatus,
    isReady: executionSnapshot !== undefined && agent?.agentDefId !== undefined,
    provenance: executionSnapshot?.provenance,
    retryTurn,
    sendMessage,
    setExecutionTarget,
  };
}

function isExecutionInProgress(snapshot: RemoteAgentExecutionSnapshot | undefined): boolean {
  const status = snapshot?.status;
  return status === 'queued' || status === 'running' || status === 'cancelling';
}

function executionTargetsEqual(left: RemoteAgentExecutionTarget, right: RemoteAgentExecutionTarget): boolean {
  if (left.kind !== right.kind) return false;
  return left.kind === 'local' || (right.kind === 'remote' && left.peerId === right.peerId);
}
