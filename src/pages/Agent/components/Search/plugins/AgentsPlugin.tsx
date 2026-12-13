import { AutocompletePlugin } from '@algolia/autocomplete-js';
import type { AgentDefinition } from 'memeloop';
import { getI18n } from 'react-i18next';

interface AgentsPluginOptions {
  onSelect: (agent: AgentDefinition) => void;
  sourceTitle: string;
}

export const createAgentsPlugin = (options: AgentsPluginOptions): AutocompletePlugin<AgentDefinition & Record<string, unknown>, unknown> => {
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

              if (!query) {
                return agents as (AgentDefinition & Record<string, unknown>)[];
              }

              const lowerCaseQuery = query.toLowerCase();
              return (agents as (AgentDefinition & Record<string, unknown>)[]).filter(agent =>
                (agent.name && agent.name.toLowerCase().includes(lowerCaseQuery)) ||
                (agent.description && agent.description.toLowerCase().includes(lowerCaseQuery))
              );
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
            item({ item, state }) {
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
                        <span
                          dangerouslySetInnerHTML={{
                            __html: highlightHits({
                              hit: item,
                              attribute: 'name',
                              query: state.query,
                            }),
                          }}
                        />
                      </div>
                      {item.description && (
                        <div className='aa-ItemContentDescription'>
                          <span
                            dangerouslySetInnerHTML={{
                              __html: highlightHits({
                                hit: item,
                                attribute: 'description',
                                query: state.query,
                              }),
                            }}
                          />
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
            options.onSelect(item);
          },
        },
      ];
    },
  } satisfies AutocompletePlugin<AgentDefinition & Record<string, unknown>, unknown>;

  return plugin;
};

function highlightHits({
  hit,
  attribute,
  query,
}: {
  hit: AgentDefinition & Record<string, unknown>;
  attribute: string;
  query: string;
}): string {
  // Get attribute value and convert to string
  const attributeValue = hit[attribute];
  let value = '';

  if (typeof attributeValue === 'string') {
    value = attributeValue;
  } else if (attributeValue === null || attributeValue === undefined) {
    // Handle empty value
  } else {
    // Try to safely convert to string
    try {
      // eslint-disable-next-line @typescript-eslint/no-base-to-string
      const stringValue = String(attributeValue);
      if (stringValue !== '[object Object]') {
        value = stringValue;
      } else {
        value = JSON.stringify(attributeValue);
      }
    } catch (error) {
      // Conversion failed; retain an empty value and make the failure observable in the native log.
      void window.service.native.log('warn', 'AgentsPlugin: failed to format a search hit', { attribute, error });
    }
  }

  // If no query or value is empty, return value directly
  if (!query || !value) return value;

  // Perform search and highlighting
  const lowerCaseValue = value.toLowerCase();
  const lowerCaseQuery = query.toLowerCase();
  const startIndex = lowerCaseValue.indexOf(lowerCaseQuery);

  if (startIndex === -1) return value;

  const endIndex = startIndex + lowerCaseQuery.length;

  return value.substring(0, startIndex) +
    `<mark>${value.substring(startIndex, endIndex)}</mark>` +
    value.substring(endIndex);
}
