import { Autocomplete, Box, Button, TextField } from '@mui/material';
import { usePreferenceObservable } from '@services/preferences/hooks';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
type ConversationOption = { id: string; name?: string };

export function DefaultAgentConversationPreference() {
  const { t } = useTranslation('agent');
  const preference = usePreferenceObservable();
  const [options, setOptions] = useState<ConversationOption[]>([]);
  const [selected, setSelected] = useState<ConversationOption | null>(null);
  const [query, setQuery] = useState('');
  const [error, setError] = useState(false);
  const conversationId = preference?.mainAgentConversationId ?? '';
  useEffect(() => {
    let cancelled = false;
    if (!conversationId) {
      setSelected(null);
      return;
    }
    void window.service.agentInstance.getAgentMetadata(conversationId).then(conversation => {
      if (!cancelled) setSelected(conversation ? { id: conversation.id, name: conversation.name } : null);
    }).catch(() => {
      if (!cancelled) setError(true);
    });
    return () => {
      cancelled = true;
    };
  }, [conversationId]);
  useEffect(() => {
    let cancelled = false;
    const timer = setTimeout(() => {
      void window.service.agentInstance.getAgents(1, 50, { searchName: query }).then(conversations => {
        if (!cancelled) setOptions(conversations.map(({ id, name }) => ({ id, name })));
      }).catch(() => {
        if (!cancelled) setError(true);
      });
    }, 200);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [query]);
  return (
    <Box sx={{ px: 2, py: 1 }}>
      <Autocomplete
        options={selected && !options.some(option => option.id === selected.id) ? [selected, ...options] : options}
        value={selected}
        getOptionLabel={option => option.name || t('Agent.Untitled')}
        getOptionKey={option => option.id}
        isOptionEqualToValue={(option, value) => option.id === value.id}
        filterOptions={items => items}
        onInputChange={(_event, value, reason) => {
          if (reason === 'input' || reason === 'clear') setQuery(value);
        }}
        onChange={(_event, value) => {
          setError(false);
          void window.service.preference.set('mainAgentConversationId', value?.id ?? '').then(() => {
            setSelected(value);
          }).catch(() => {
            setError(true);
          });
        }}
        renderInput={parameters => (
          <TextField
            {...parameters}
            label={t('Preference.DefaultConversation')}
            error={error}
            helperText={error ? t('Preference.DefaultConversationError') : t('Preference.DefaultConversationDescription')}
          />
        )}
      />
      {conversationId && (
        <Button
          onClick={() => {
            void window.service.preference.set('mainAgentConversationId', '').then(() => {
              setSelected(null);
              setError(false);
            }).catch(() => {
              setError(true);
            });
          }}
        >
          {t('Preference.DefaultConversationClear')}
        </Button>
      )}
    </Box>
  );
}
