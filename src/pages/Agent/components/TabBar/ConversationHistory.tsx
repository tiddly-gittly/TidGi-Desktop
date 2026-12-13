import { Box, Button, List, ListItemButton, ListItemText, Typography } from '@mui/material';
import { useTranslation } from 'react-i18next';
import { useTabStore } from '../../store/tabStore';
import { TabType } from '../../types/tab';
import { useConversationDirectory } from './useConversationDirectory';

export function ConversationHistory({ open, onSelect }: { open: boolean; onSelect: () => void }) {
  const { t } = useTranslation('agent');
  const { tabs, setActiveTab, addTab } = useTabStore();
  const directory = useConversationDirectory(open);
  return (
    <Box data-testid='conversation-history' sx={{ p: 1 }}>
      <Typography variant='subtitle2'>{t('ConversationHistory.Title')}</Typography>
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
          <ListItemButton
            key={conversation.conversationId}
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
        ))}
      </List>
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
    </Box>
  );
}
