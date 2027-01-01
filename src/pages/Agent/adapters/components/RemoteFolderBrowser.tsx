import ArrowUpwardIcon from '@mui/icons-material/ArrowUpward';
import FolderOutlinedIcon from '@mui/icons-material/FolderOutlined';
import { Alert, Box, Button, LinearProgress, List, ListItemButton, ListItemIcon, ListItemText, Typography } from '@mui/material';
import type { ConversationFolderPage } from '@services/agentInstance/interface';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';

/** Directory names belong to the peer's OS, not the renderer's. */
function childPath(parent: string, name: string) {
  const separator = parent.startsWith('/') ? '/' : '\\';
  return `${parent}${parent.endsWith(separator) ? '' : separator}${name}`;
}

interface FolderRequest {
  path?: string;
  previous?: ConversationFolderPage;
}

interface Props {
  conversationId: string;
  peerId: string;
  disabled: boolean;
  onPath: (path: string | undefined) => void;
}

/** Mounted only for the explicitly chosen remote folder action. */
export function RemoteFolderBrowser({ conversationId, peerId, disabled, onPath }: Props) {
  const { t } = useTranslation('agent');
  const [request, setRequest] = useState<FolderRequest>({});
  const [result, setResult] = useState<{ request: FolderRequest; page?: ConversationFolderPage }>();
  const loading = result?.request !== request;
  const page = loading ? request.previous : result.page;
  const navigate = (next: FolderRequest) => () => {
    onPath(undefined);
    setRequest(next);
  };
  useEffect(() => {
    let current = true;
    const { path, previous } = request;
    void window.service.agentInstance.listConversationFolders(conversationId, peerId, path, previous?.nextOffset).then(page => {
      if (!current) return;
      const folders = previous?.path === page.path ? [...previous.folders, ...page.folders] : page.folders;
      setResult({ request, page: { ...page, folders } });
      onPath(page.path);
    }).catch(() => {
      if (current) setResult({ request });
    });
    return () => {
      current = false;
    };
  }, [conversationId, peerId, request, onPath]);

  return (
    <Box sx={{ minWidth: 0 }}>
      {loading && <LinearProgress aria-label={t('translation:Loading')} />}
      {!loading && !page && (
        <Alert severity='error' action={<Button onClick={navigate({ ...request })}>{t('Chat.Actions.Retry')}</Button>}>
          {t('Chat.Location.BrowseFailed')}
        </Alert>
      )}
      {page && (
        <>
          <Typography sx={{ overflowWrap: 'anywhere' }}>{page.path}</Typography>
          {page.parent !== null && (
            <Button size='small' startIcon={<ArrowUpwardIcon />} disabled={disabled || loading} onClick={navigate({ path: page.parent })}>
              {t('Chat.Location.ParentFolder')}
            </Button>
          )}
          <List dense sx={{ maxHeight: '32vh', overflowY: 'auto' }}>
            {page.folders.map(name => (
              <ListItemButton key={name} disabled={disabled || loading} onClick={navigate({ path: childPath(page.path, name) })}>
                <ListItemIcon sx={{ minWidth: 32 }}>
                  <FolderOutlinedIcon fontSize='small' />
                </ListItemIcon>
                <ListItemText sx={{ overflowWrap: 'anywhere' }} primary={name} />
              </ListItemButton>
            ))}
            {page.nextOffset !== undefined && (
              <Button disabled={disabled || loading} onClick={navigate({ path: page.path, previous: page })}>
                {t('Chat.Location.MoreFolders')} ({page.folders.length}/{page.total})
              </Button>
            )}
          </List>
          {!page.folders.length && <Typography variant='body2' color='text.secondary'>{t('Chat.Location.NoSubfolders')}</Typography>}
        </>
      )}
    </Box>
  );
}
