import type { ComposerAction } from '@memeloop/react-ui/agent';
import ClearIcon from '@mui/icons-material/Clear';
import FolderOpenOutlinedIcon from '@mui/icons-material/FolderOpenOutlined';
import LibraryBooksOutlinedIcon from '@mui/icons-material/LibraryBooksOutlined';
import {
  Alert,
  Autocomplete,
  Button,
  Checkbox,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  FormControlLabel,
  IconButton,
  LinearProgress,
  List,
  ListItem,
  ListItemText,
  MenuItem,
  TextField,
  Typography,
} from '@mui/material';
import type { ConversationResource } from '@services/agentInstance/interface';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useConversationFolder } from '../hooks/useConversationFolder';
import type { useExecutionTargets } from '../hooks/useExecutionTargets';
import { useRemoteLocations, useRemoteWikiCatalog, type WikiPicker } from '../hooks/useRemoteLocations';
import { RemoteFolderBrowser } from './RemoteFolderBrowser';

type LocationChoice =
  | { kind: 'folder'; peerId?: string; path?: string }
  | { kind: 'wiki'; peerId?: string; id?: string | null }
  | { kind: 'clear'; peerId?: string; resource: 'folder' | 'wiki'; value: string; label: string };

function resourceKey(item: ConversationResource) {
  return `${item.type}:${encodeURIComponent(item.nodeId)}:${item.type === 'wiki' ? item.workspaceId : item.path}`;
}

function indexResources(items: readonly ConversationResource[] = []) {
  return new Map(items.map(item => [resourceKey(item), item]));
}

async function updateResources(conversationId: string, action: 'attach' | 'remove', item: ConversationResource) {
  // The setter replaces the list. Include changes made while the picker was open.
  const { resources = [] } = await window.service.agentInstance.getConversationLocations(conversationId);
  const next = indexResources(resources);
  const key = resourceKey(item);
  if (action === 'remove') {
    if (!next.delete(key)) return;
  } else {
    if (next.has(key) && next.size === resources.length) return;
    next.set(key, item);
  }
  await window.service.agentInstance.setConversationResources(conversationId, [...next.values()]);
}

export function useLocationActions(conversationId: string, workspace: WikiPicker, target: ReturnType<typeof useExecutionTargets>['locationTarget'], disabled: boolean) {
  const { t } = useTranslation('agent');
  const { peerId, offline, deviceName, localPeerId, peers } = target;
  const local = useConversationFolder(conversationId);
  const [choice, setChoice] = useState<LocationChoice>();
  const [persist, setPersist] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const clearing = choice?.kind === 'clear';
  const selectedPeer = clearing ? undefined : choice?.peerId;
  const disconnected = !!selectedPeer && (selectedPeer === peerId ? offline : !peers.some(peer => peer.peerId === selectedPeer && !peer.offline));
  const otherPeer = !disconnected && selectedPeer !== peerId ? selectedPeer : undefined;
  const remote = useRemoteLocations(conversationId, peerId, offline, otherPeer);
  const attached = indexResources(remote.values?.resources);
  const otherCatalog = useRemoteWikiCatalog(conversationId, choice?.kind === 'wiki' ? otherPeer : undefined, remote.values);
  const picker = peerId ? remote.picker : workspace;
  const source = !selectedPeer ? workspace : otherPeer ? otherCatalog : remote.picker;
  const wikiId = choice?.kind === 'wiki' ? choice.id === undefined ? source.pickerWorkspaceId : choice.id : null;
  const wiki = source.workspaces.find(item => item.id === wikiId);
  const wikiLabel = ({ id, name }: WikiPicker['workspaces'][number]) => {
    const title = name.trim() || id;
    return id === 'default' && title === 'default' ? t('Chat.Workspace.ExecutionDefault') : title;
  };
  const generation = useRef(0);
  const onPath = useCallback((path?: string) => {
    setChoice(previous => previous?.kind === 'folder' && previous.peerId ? { ...previous, path } : previous);
  }, []);
  const close = () => {
    setChoice(undefined);
    setPersist(false);
    setFailed(false);
  };
  useEffect(() => {
    close();
    setBusy(false);
    return () => {
      generation.current++;
    };
  }, [conversationId, peerId]);
  useEffect(() => {
    if (disconnected) onPath(undefined);
  }, [disconnected, onPath]);

  const pickFolder = async () => {
    const current = generation.current;
    setBusy(true);
    setFailed(false);
    try {
      // Passing a defaultPath makes the native service return that path on cancel.
      const [path] = await window.service.native.pickDirectory();
      if (path && current === generation.current) setChoice({ kind: 'folder', path });
    } catch (error) {
      if (current === generation.current) setFailed(true);
      void window.service.native.log('warn', 'Failed to choose a folder', { error });
    } finally {
      if (current === generation.current) setBusy(false);
    }
  };
  const folderOwner = remote.values?.folder?.nodeId;
  const wikiOwner = remote.values?.wiki?.nodeId;
  const selectedFolder = remote.values?.folder?.path ?? local.folder;
  const selectedWiki = remote.values?.wiki?.workspaceId ?? workspace.pickerWorkspaceId;
  const folderPeer = folderOwner === localPeerId ? undefined : folderOwner;
  const wikiPeer = wikiOwner === localPeerId ? undefined : wikiOwner;
  const resource = clearing ? choice.resource : choice?.kind;
  const defaultPeer = resource === 'wiki' ? wikiPeer : folderPeer;
  const defaultValue = resource === 'wiki' ? selectedWiki : selectedFolder;
  const stale = clearing && (choice.value !== defaultValue || choice.peerId !== defaultPeer);
  const canPersist = choice?.kind !== 'folder' || !!selectedPeer || local.available;
  const nodeId = selectedPeer ?? localPeerId;
  const blocked = disabled || busy || stale || disconnected || (!clearing && !nodeId) || (!canPersist && persist) ||
    (choice?.kind === 'wiki' && (!wiki || source.loading || source.unavailable)) || (choice?.kind === 'folder' && !choice.path);
  const apply = async (remove?: ConversationResource) => {
    if (!choice || (remove ? disabled || busy : blocked)) return;
    const current = generation.current;
    setBusy(true);
    setFailed(false);
    try {
      if (remove) {
        await updateResources(conversationId, 'remove', remove);
        return;
      }
      if (choice.kind === 'clear') {
        if (choice.peerId) await remote.save(choice.resource === 'wiki' ? { wiki: null } : { folder: null }, choice.peerId);
        else if (choice.resource === 'wiki') await workspace.select(null);
        else await local.select(null);
      } else if (nodeId && choice.kind === 'folder' && choice.path) {
        await updateResources(conversationId, 'attach', { type: 'folder', nodeId, path: choice.path });
        if (persist) {
          if (choice.peerId) await remote.save({ folder: choice.path }, choice.peerId);
          else await local.select(choice.path);
        }
      } else if (nodeId && wiki) {
        await updateResources(conversationId, 'attach', { type: 'wiki', nodeId, workspaceId: wiki.id, name: wiki.name });
        if (persist) {
          if (choice.peerId) await remote.save({ wiki: wiki.id }, choice.peerId);
          else await workspace.select(wiki.id);
        }
      }
      if (generation.current === current) close();
    } catch (error) {
      if (generation.current === current) setFailed(true);
      void window.service.native.log('warn', 'Failed to apply conversation location', { error });
    } finally {
      if (generation.current === current) setBusy(false);
    }
  };

  const targetLabel = deviceName(peerId);
  const actions: ComposerAction[] = [
    {
      id: 'attach-folder',
      label: t('Chat.Location.AttachFolder'),
      icon: <FolderOpenOutlinedIcon fontSize='small' />,
      disabled: disabled || busy,
      run: () => {
        setChoice({ kind: 'folder', peerId });
      },
    },
    {
      id: 'attach-wiki',
      label: t('Chat.Location.AttachWiki'),
      icon: <LibraryBooksOutlinedIcon fontSize='small' />,
      disabled: disabled || busy,
      run: () => {
        setChoice({ kind: 'wiki', peerId });
      },
    },
  ];
  const defaultLabel = resource === 'wiki' ? t('Chat.Location.DefaultWiki') : t('Chat.Location.DefaultFolder');
  const defaultCatalog = !wikiPeer ? workspace : wikiPeer === peerId ? remote.picker : wikiPeer === otherPeer ? otherCatalog : undefined;
  const defaultName = resource === 'wiki' && selectedWiki
    ? wikiLabel(defaultCatalog?.workspaces.find(item => item.id === selectedWiki) ?? { id: selectedWiki, name: selectedWiki })
    : selectedFolder;
  const title = clearing ? defaultLabel : resource === 'wiki' ? t('Chat.Location.AttachWiki') : t('Chat.Location.AttachFolder');
  const dialog = choice && (
    <Dialog open fullWidth maxWidth='xs' onClose={busy ? undefined : close}>
      <DialogTitle>{title}</DialogTitle>
      <DialogContent sx={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 1.5, '&&': { pt: 1 } }}>
        {(failed || stale) && <Alert severity='error'>{t('Chat.OperationError')}</Alert>}
        {!clearing && (
          <TextField
            select
            size='small'
            label={t('Chat.Location.Device')}
            disabled={busy}
            value={selectedPeer ?? ''}
            slotProps={{ inputLabel: { shrink: true }, select: { displayEmpty: true } }}
            onChange={event => {
              setFailed(false);
              setChoice({ kind: choice.kind, peerId: event.target.value || undefined });
            }}
          >
            <MenuItem value=''>{deviceName()}</MenuItem>
            {peers.map(peer => <MenuItem key={peer.peerId} value={peer.peerId} disabled={peer.offline}>{deviceName(peer.peerId)}</MenuItem>)}
            {selectedPeer && !peers.some(peer => peer.peerId === selectedPeer) && <MenuItem value={selectedPeer} disabled>{deviceName(selectedPeer)}</MenuItem>}
          </TextField>
        )}
        {disconnected && <Alert severity='warning'>{t('Chat.Location.Unavailable', { device: deviceName(selectedPeer) })}</Alert>}
        {choice.kind === 'folder' && choice.peerId && !disconnected && (
          <RemoteFolderBrowser key={choice.peerId} conversationId={conversationId} peerId={choice.peerId} disabled={busy} onPath={onPath} />
        )}
        {choice.kind === 'folder' && !choice.peerId && (
          <>
            <Button variant='outlined' disabled={busy} startIcon={<FolderOpenOutlinedIcon />} onClick={() => void pickFolder()}>
              {t('Chat.Location.ChooseFolder')}
            </Button>
            {choice.path && <Typography sx={{ overflowWrap: 'anywhere' }}>{choice.path}</Typography>}
          </>
        )}
        {choice.kind === 'wiki' && !disconnected && source.loading && <LinearProgress aria-label={t('translation:Loading')} />}
        {choice.kind === 'wiki' && !disconnected && source.unavailable && (
          <Alert severity='error' action={<Button onClick={otherPeer ? otherCatalog.retry : remote.retry}>{t('Chat.Actions.Retry')}</Button>}>
            {t('Chat.Location.LoadFailed', { device: deviceName(selectedPeer) })}
          </Alert>
        )}
        {choice.kind === 'wiki' && !disconnected && !source.loading && !source.unavailable && (
          <Autocomplete
            key={selectedPeer ?? ''}
            autoHighlight
            size='small'
            disabled={busy}
            options={source.workspaces}
            value={wiki ?? null}
            getOptionKey={item => item.id}
            getOptionLabel={wikiLabel}
            noOptionsText={t('Agent.Attachment.NoOptions')}
            onChange={(_, item) => {
              setChoice({ ...choice, id: item?.id ?? null });
            }}
            renderInput={parameters => <TextField {...parameters} label={t('Chat.Workspace.Label')} />}
          />
        )}
        {clearing && <Typography sx={{ overflowWrap: 'anywhere' }}>{deviceName(choice.peerId)} · {choice.label}</Typography>}
        {!clearing && (
          <>
            <FormControlLabel
              label={t('Chat.Location.SetDefault')}
              control={
                <Checkbox
                  checked={persist}
                  disabled={busy || disconnected || !canPersist}
                  onChange={(_, checked) => {
                    setPersist(checked);
                  }}
                />
              }
            />
            <Typography variant='body2' color='text.secondary'>{persist ? t('Chat.Location.DefaultHint') : t('Chat.Location.AttachHint')}</Typography>
            {defaultValue && (
              <Button
                data-testid={`conversation-default-${choice.kind}`}
                size='small'
                title={t('Chat.Location.ClearDefault')}
                endIcon={<ClearIcon />}
                disabled={busy}
                sx={{ justifyContent: 'flex-start', overflowWrap: 'anywhere', textTransform: 'none' }}
                onClick={() => {
                  setFailed(false);
                  setChoice({ kind: 'clear', resource: choice.kind, peerId: defaultPeer, value: defaultValue, label: defaultName ?? defaultValue });
                }}
              >
                {defaultLabel} · {deviceName(defaultPeer)} · {defaultName}
              </Button>
            )}
            {attached.size > 0 && (
              <div>
                <Typography variant='subtitle2'>{t('Chat.Location.Attached')}</Typography>
                <List dense disablePadding aria-label={t('Chat.Location.Attached')}>
                  {[...attached].map(([key, item]) => {
                    const id = item.type === 'folder' ? item.path : item.workspaceId;
                    const name = item.type === 'folder' ? item.name || id : wikiLabel({ id, name: item.name ?? id });
                    const device = deviceName(item.nodeId);
                    const label = `${device} · ${name}`;
                    return (
                      <ListItem
                        key={key}
                        disableGutters
                        sx={{ gap: 1, overflowWrap: 'anywhere' }}
                        secondaryAction={
                          <IconButton
                            size='small'
                            disabled={disabled || busy}
                            aria-label={t('Chat.Location.Remove', { resource: label })}
                            onClick={() => void apply(item)}
                          >
                            <ClearIcon fontSize='small' />
                          </IconButton>
                        }
                      >
                        {item.type === 'folder' ? <FolderOpenOutlinedIcon fontSize='small' /> : <LibraryBooksOutlinedIcon fontSize='small' />}
                        <ListItemText primary={label} secondary={name !== id ? id : undefined} />
                      </ListItem>
                    );
                  })}
                </List>
              </div>
            )}
          </>
        )}
      </DialogContent>
      <DialogActions>
        <Button disabled={busy} onClick={close}>{t('Chat.Cancel')}</Button>
        <Button variant='contained' disabled={blocked} onClick={() => void apply()}>
          {clearing ? t('Chat.Location.ClearDefault') : persist ? t('EditAgent.Save') : t('Chat.Location.Attach')}
        </Button>
      </DialogActions>
    </Dialog>
  );
  const notice = remote.failed && (
    <Alert severity='warning' action={!offline && <Button onClick={remote.retry}>{t('Chat.Actions.Retry')}</Button>}>
      {offline ? t('Chat.Location.Unavailable', { device: targetLabel }) : t('Chat.Location.LoadFailed', { device: targetLabel })}
    </Alert>
  );
  return { actions, dialog, picker, notice, waitForSave: remote.waitForSave, wikiBinding: remote.values?.wiki, locationsReady: remote.values !== undefined };
}
