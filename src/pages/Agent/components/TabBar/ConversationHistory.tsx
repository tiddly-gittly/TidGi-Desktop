import DeleteForever from '@mui/icons-material/DeleteForever';
import DeleteOutline from '@mui/icons-material/DeleteOutlined';
import Restore from '@mui/icons-material/Restore';
import { Alert, Box, Button, IconButton, List, ListItem, ListItemButton, ListItemText, Tooltip, Typography } from '@mui/material';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useTabStore } from '../../store/tabStore';
import { TabType } from '../../types/tab';
import { type ConversationDirectoryView, useConversationDirectory } from './useConversationDirectory';

const views = [
  ['otherDevices', 'ConversationHistory.OtherDevices'],
  ['all', 'ConversationHistory.Title'],
  ['trash', 'ConversationHistory.Trash'],
] as const;

export function ConversationHistory({ open, onSelect }: { open: boolean; onSelect: () => void }) {
  const { t } = useTranslation('agent');
  const { tabs, setActiveTab, addTab } = useTabStore();
  const [view, setView] = useState<ConversationDirectoryView>('otherDevices');
  const trash = view === 'trash';
  const [error, setError] = useState(false);
  const directory = useConversationDirectory(open, undefined, view);
  async function change(id: string, action: 'deleteAgent' | 'restoreConversation' | 'purgeConversation') {
    if (action === 'purgeConversation' && !window.confirm(t('ConversationHistory.ConfirmPurge'))) return;
    setError(false);
    try {
      await window.service.agentInstance[action](id);
      await directory.refresh();
    } catch {
      setError(true);
    }
  }
  return (
    <Box data-testid='conversation-history' sx={{ p: 1 }}>
      <Box sx={{ display: 'flex', flexWrap: 'wrap', gap: 0.5, mb: 0.5 }}>
        {views.map(([id, label]) => (
          <Button
            key={id}
            size='small'
            aria-pressed={view === id}
            data-testid={`conversation-history-${id}`}
            color={view === id ? 'primary' : 'inherit'}
            sx={{ minWidth: 0, textTransform: 'none', bgcolor: view === id ? 'action.selected' : undefined }}
            onClick={() => {
              setError(false);
              setView(id);
            }}
          >
            {t(label)}
          </Button>
        ))}
      </Box>
      {error && <Alert severity='error'>{t('ConversationHistory.Retry')}</Alert>}
      {directory.failed && (
        <Button
          onClick={() => {
            void directory.refresh();
          }}
        >
          {t('ConversationHistory.Retry')}
        </Button>
      )}
      {!directory.loading && !directory.failed && directory.page?.total === 0 && <Typography variant='body2'>{t('ConversationHistory.Empty')}</Typography>}
      <List dense disablePadding>
        {directory.page?.items.map(conversation => (
          <ListItem disablePadding key={conversation.conversationId}>
            <ListItemButton
              component='div'
              disabled={trash}
              onClick={() => {
                const existing = tabs.find(tab => tab.type === TabType.CHAT && tab.agentId === conversation.conversationId);
                if (existing) {
                  setActiveTab(existing.id);
                  onSelect();
                } else {
                  void addTab(TabType.CHAT, { agentId: conversation.conversationId, agentDefId: conversation.definitionId, title: conversation.title }).then(onSelect);
                }
              }}
            >
              <ListItemText primary={conversation.title} secondary={conversation.lastMessagePreview} slotProps={{ primary: { noWrap: true }, secondary: { noWrap: true } }} />
            </ListItemButton>
            {trash && (
              <Tooltip title={t('ConversationHistory.Restore')}>
                <IconButton size='small' onClick={() => void change(conversation.conversationId, 'restoreConversation')}>
                  <Restore fontSize='small' />
                </IconButton>
              </Tooltip>
            )}
            <Tooltip title={t(trash ? 'ConversationHistory.Purge' : 'ConversationHistory.MoveToTrash')}>
              <IconButton size='small' onClick={() => void change(conversation.conversationId, trash ? 'purgeConversation' : 'deleteAgent')}>
                {trash ? <DeleteForever fontSize='small' /> : <DeleteOutline fontSize='small' />}
              </IconButton>
            </Tooltip>
          </ListItem>
        ))}
      </List>
      {(directory.page?.hasMoreAfter || directory.page?.hasMoreBefore) && (
        <Box sx={{ display: 'flex', justifyContent: 'space-between' }}>
          <Button
            disabled={directory.loading || !directory.page?.hasMoreAfter}
            onClick={() => {
              void directory.newer();
            }}
          >
            {t('ConversationHistory.Newer')}
          </Button>
          <Button
            disabled={directory.loading || !directory.page?.hasMoreBefore}
            onClick={() => {
              void directory.older();
            }}
          >
            {t('ConversationHistory.Older')}
          </Button>
        </Box>
      )}
    </Box>
  );
}
