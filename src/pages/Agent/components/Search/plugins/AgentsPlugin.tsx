import type { AutocompletePlugin } from '@algolia/autocomplete-js';
import type { AgentDefinition } from 'memeloop';
import { getI18n } from 'react-i18next';

interface AgentsPluginOptions {
  onSelect: (agent: AgentDefinition) => void;
  sourceTitle: string;
}

// Autocomplete decorates its hits with bookkeeping fields. Keep those fields
// outside the definition that will be cloned and persisted by the editor.
type TemplateHit = { definition: AgentDefinition };

export const createAgentsPlugin = (options: AgentsPluginOptions): AutocompletePlugin<TemplateHit, unknown> => {
  // Get translation function, but fallback gracefully in test environment
  let t: (key: string) => string;
  let errorMessage: string | undefined;
  try {
    t = getI18n().t;
  } catch (error) {
    // Fallback for test environment
    t = (key: string) => key;
    void window.service.native.log('warn', 'AgentsPlugin: i18n was unavailable while creating the search plugin', { error });
  }
  const plugin = {
    getSources({ query }) {
      return [
        {
          sourceId: 'templateAgentsSource',
          getItems: async () => {
            try {
              const agents = await window.service.agentDefinition.getAgentTemplates();
              errorMessage = undefined;

              const lowerCaseQuery = query.toLowerCase();
              return agents
                .filter(agent => !query || agent.name.toLowerCase().includes(lowerCaseQuery) || agent.description.toLowerCase().includes(lowerCaseQuery))
                .map(definition => ({ definition }));
            } catch (error) {
              errorMessage = t('Search.FailedToFetchAgents');
              void window.service.native.log('error', 'Failed to load agent templates', { error });
              return [];
            }
          },
          templates: {
            header() {
              return (
                <div className='aa-SourceHeader'>
                  <div className='aa-SourceHeaderTitle'>{options.sourceTitle}</div>
                </div>
              );
            },
            item({ item: { definition: item }, state }) {
              return (
                <div className='aa-ItemWrapper' data-agent-definition-id={item.id}>
                  <div className='aa-ItemContent'>
                    <div className='aa-ItemIcon'>
                      {item.avatarUrl
                        ? (
                          <img
                            src={item.avatarUrl}
                            alt={item.name}
                            width='24'
                            height='24'
                            style={{ borderRadius: '4px' }}
                          />
                        )
                        : (
                          <div
                            style={{
                              display: 'flex',
                              alignItems: 'center',
                              justifyContent: 'center',
                              width: '24px',
                              height: '24px',
                              borderRadius: '4px',
                              backgroundColor: '#f0f0f0',
                            }}
                          >
                            🤖
                          </div>
                        )}
                    </div>
                    <div className='aa-ItemContentBody'>
                      <div className='aa-ItemContentTitle'>
                        {highlightHit(item.name, state.query)}
                      </div>
                      {item.description && (
                        <div className='aa-ItemContentDescription'>
                          {highlightHit(item.description, state.query)}
                        </div>
                      )}
                    </div>
                  </div>
                </div>
              );
            },
            noResults() {
              return (
                <div className='aa-ItemWrapper' role={errorMessage ? 'alert' : undefined}>
                  <div className='aa-ItemContent'>{errorMessage ?? t('Search.NoAgentsFound')}</div>
                </div>
              );
            },
          },
          onSelect: ({ item }) => {
            options.onSelect(item.definition);
          },
        },
      ];
    },
  } satisfies AutocompletePlugin<TemplateHit, unknown>;

  return plugin;
};

function highlightHit(value: string, query: string) {
  if (!query) return value;
  const start = value.toLowerCase().indexOf(query.toLowerCase());
  if (start < 0) return value;
  const end = start + query.length;
  return (
    <>
      {value.slice(0, start)}
      <mark>{value.slice(start, end)}</mark>
      {value.slice(end)}
    </>
  );
}
