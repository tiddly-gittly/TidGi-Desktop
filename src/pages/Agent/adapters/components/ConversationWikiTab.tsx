import { WIKI_RPC_SCHEME } from '@/constants/protocol';
import RefreshIcon from '@mui/icons-material/Refresh';
import { Alert, Box, IconButton, LinearProgress, Select, Stack } from '@mui/material';
import type { ConversationLocations } from '@services/agentInstance/interface';
import { useWorkspacesListObservable } from '@services/workspaces/hooks';
import { isWikiWorkspace } from '@services/workspaces/interface';
import React, { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { WikiEmbedTabContent } from '../../TabContent/TabTypes/WikiEmbedTabContent';
import type { IWikiEmbedTab } from '../../types/tab';
import { useDeviceDirectory } from '../hooks/useExecutionTargets';
import { useRemoteWikiCatalog } from '../hooks/useRemoteLocations';

type Props = { tab: IWikiEmbedTab };

function WikiFrame({ conversationId, peerId, workspaceId, title, offline }: {
  conversationId: string;
  peerId: string | null;
  workspaceId: string;
  title: string;
  offline: boolean;
}) {
  const { t } = useTranslation('agent');
  const [url, setUrl] = useState<string | null>();
  // Wait for a connection on initial load. An open TiddlyWeb client handles
  // reconnection itself; remounting it would discard unsaved edits.
  const waiting = offline && !url;
  useEffect(() => {
    if (waiting) return;
    setUrl(undefined);
    const { agentInstance } = window.service;
    let active = true;
    let opened: string | undefined;
    function close(value: string) {
      void agentInstance.closeConversationWiki(value).catch((error: unknown) => {
        void window.service.native.log('warn', 'Failed to close conversation Wiki', { error });
      });
    }
    void agentInstance.openConversationWiki(conversationId, peerId, workspaceId).then(value => {
      // A superseded request still owns a protocol registration, even if its frame never mounted.
      if (!active) {
        close(value);
        return;
      }
      opened = value;
      setUrl(value.startsWith(`${WIKI_RPC_SCHEME}://`) && /^[a-z0-9-]+\/$/iu.test(value.slice(WIKI_RPC_SCHEME.length + 3)) ? value : null);
    }).catch(() => {
      if (active) setUrl(null);
    });
    return () => {
      active = false;
      if (opened) close(opened);
    };
  }, [conversationId, peerId, workspaceId, waiting]);
  if (waiting || url === null) return <Alert severity='warning'>{t('Chat.WikiReader.Failed')}</Alert>;
  if (!url) return <LinearProgress />;
  return (
    <Box
      component='iframe'
      title={title}
      src={url}
      sandbox='allow-scripts allow-same-origin allow-forms allow-downloads allow-popups'
      referrerPolicy='no-referrer'
      sx={{ border: 0, width: '100%', flex: 1, minHeight: 0 }}
    />
  );
}

export function ConversationWikiTab({ tab }: Props) {
  return <WikiTab key={tab.id} tab={tab} />;
}

function WikiTab({ tab }: Props) {
  const { t } = useTranslation('agent');
  const [localPeerId, setLocalPeerId] = useState<string>();
  const [failed, setFailed] = useState(false);
  const [saving, setSaving] = useState(false);
  const { locationTarget: target } = useDeviceDirectory(localPeerId, tab.peerId);
  const local = useWorkspacesListObservable()?.filter(item => isWikiWorkspace(item) && !item.isSubWiki);
  const [attempt, refresh] = useState(0);
  const [locations, setLocations] = useState<ConversationLocations>();
  const { conversationId, peerId: remote, workspaceId } = tab;
  useEffect(() => {
    void window.service.deviceNetwork.getLocalIdentity().then(identity => {
      setLocalPeerId(identity.peerId);
    }).catch(() => {
      setFailed(true);
    });
  }, [attempt]);
  useEffect(() => {
    if (!conversationId) return;
    let revision = 0;
    const load = () => {
      const current = ++revision;
      void window.service.agentInstance.getConversationLocations(conversationId).then(values => {
        if (current === revision) setLocations(values);
      }).catch((error: unknown) => {
        void window.service.native.log('warn', 'Wiki tab attachment list unavailable', { error });
      });
    };
    load();
    const subscription = window.observables.agentInstance.conversationLocationsChanged$.subscribe(id => {
      if (id === conversationId) load();
    });
    return () => {
      revision++;
      subscription.unsubscribe();
    };
  }, [attempt, conversationId]);
  const device = remote ?? localPeerId;
  const catalog = useRemoteWikiCatalog(conversationId ?? tab.id, target.offline ? undefined : remote);
  const available = new Map((remote ? catalog.workspaces : local ?? []).map(item => [item.id, item.name || item.id]));
  const attached = locations?.resources?.filter(resource => resource.type === 'wiki') ?? [];
  const devices = new Set([...attached.map(item => item.nodeId), locations?.wiki?.nodeId, localPeerId, ...target.peers.map(item => item.peerId), device]);
  const wikis = new Map<string, string>();
  for (const item of attached) {
    if (item.nodeId === device) wikis.set(item.workspaceId, item.name?.trim() || available.get(item.workspaceId) || item.workspaceId);
  }
  if (locations?.wiki && locations.wiki.nodeId === device && !wikis.has(locations.wiki.workspaceId)) {
    const id = locations.wiki.workspaceId;
    wikis.set(id, available.get(id) ?? id);
  }
  wikis.set('default', t('Chat.WikiReader.Default'));
  for (const [id, name] of available) {
    if (!wikis.has(id)) wikis.set(id, name);
  }
  if (!wikis.has(workspaceId)) wikis.set(workspaceId, tab.title || workspaceId);
  const viewKey = JSON.stringify([remote, workspaceId, attempt]);
  const select = (node: string, wiki: string) => {
    const peerId = node === localPeerId ? undefined : node;
    const title = wiki === 'default'
      ? t('Chat.WikiReader.Default')
      : (node === device && wikis.get(wiki)) || attached.find(item => item.nodeId === node && item.workspaceId === wiki)?.name || wiki;
    setSaving(true);
    setFailed(false);
    void window.service.agentBrowser.updateTab(tab.id, { workspaceId: wiki, peerId, title }).catch(() => {
      setFailed(true);
    }).finally(() => {
      setSaving(false);
    });
  };
  return (
    <Stack
      component='aside'
      aria-label={t('Chat.WikiReader.Open')}
      spacing={1}
      sx={{
        p: 1,
        bgcolor: 'background.paper',
        overflow: 'hidden',
        minWidth: 0,
        minHeight: 0,
        flex: 1,
      }}
    >
      <Stack direction='row' spacing={1} sx={{ alignItems: 'center' }}>
        <Select
          native
          size='small'
          disabled={saving || !localPeerId}
          sx={{ flex: 1, minWidth: 0 }}
          inputProps={{ 'aria-label': t('Chat.Location.Device') }}
          value={device ?? ''}
          onChange={event => {
            const next = event.target.value;
            select(next, locations?.wiki?.nodeId === next ? locations.wiki.workspaceId : 'default');
          }}
        >
          {[...devices].map(id => id && <option key={id} value={id}>{target.deviceName(id)}</option>)}
        </Select>
        <Select
          native
          size='small'
          disabled={saving || !device}
          sx={{ flex: 1, minWidth: 0 }}
          inputProps={{ 'aria-label': t('Chat.Workspace.Label') }}
          value={workspaceId}
          onChange={event => {
            if (device) select(device, event.target.value);
          }}
        >
          {[...wikis].map(([id, name]) => <option key={id} value={id}>{name}</option>)}
        </Select>
        <IconButton
          aria-label={t('ContextMenu.Refresh')}
          onClick={() => {
            setFailed(false);
            if (remote) catalog.retry();
            refresh(n => n + 1);
          }}
        >
          <RefreshIcon />
        </IconButton>
      </Stack>
      {failed && <Alert severity='warning'>{t('Chat.WikiReader.Failed')}</Alert>}
      {!remote && workspaceId !== 'default'
        ? (
          <Box sx={{ flex: 1, minHeight: 0 }}>
            {local === undefined ? <LinearProgress /> : available.has(workspaceId)
              ? <WikiEmbedTabContent key={viewKey} tab={tab} />
              : <Alert severity='warning'>{t('Chat.WikiReader.Failed')}</Alert>}
          </Box>
        )
        : (
          <WikiFrame
            key={viewKey}
            conversationId={conversationId ?? tab.id}
            peerId={remote ?? null}
            offline={target.offline}
            workspaceId={workspaceId}
            title={`TiddlyWiki · ${wikis.get(workspaceId)} · ${target.deviceName(device)}`}
          />
        )}
    </Stack>
  );
}
