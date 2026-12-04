import { Box } from '@mui/material';
import { styled } from '@mui/material/styles';
import { getDefaultAgentDefinitionId } from '@services/agentDefinition/defaults';
import { WindowNames } from '@services/windows/WindowProperties';
import { useEffect, useRef, useState } from 'react';
import { TabListDropdown } from '../components/TabBar/TabListDropdown';
import { useTabStore } from '../store/tabStore';
import { TabItem, TabType } from '../types/tab';

import { TabContentView } from './TabContentView';

const ContentContainer = styled(Box)`
  flex: 1;
  display: flex;
  flex-direction: column;
  height: 100%;
  position: relative;
  overflow: hidden;
  background-color: ${props => props.theme.palette.background.paper};
`;

const FallbackHeader = styled(Box)`
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 8px 16px;
  border-bottom: 1px solid ${props => props.theme.palette.divider};
`;

function getWikiEmbedWorkspaceIds(tab: TabItem): string[] {
  if (tab.type === TabType.WIKI_EMBED) {
    return [tab.workspaceId];
  }
  if (tab.type === TabType.SPLIT_VIEW) {
    return tab.childTabs.flatMap(getWikiEmbedWorkspaceIds);
  }
  return [];
}

export const TabContentArea: React.FC = () => {
  const { tabs, activeTabId, initialized, addTab } = useTabStore();
  const openingConversation = useRef(false);
  const [showTabControls, setShowTabControls] = useState(false);
  const previousActiveTabIdReference = useRef<string | null>(null);
  const tabsReference = useRef(tabs);
  tabsReference.current = tabs;

  useEffect(() => {
    const previousId = previousActiveTabIdReference.current;
    previousActiveTabIdReference.current = activeTabId;

    if (previousId === null || previousId === activeTabId) return;

    const previousTab = tabsReference.current.find(tab => tab.id === previousId);
    if (previousTab === undefined) return;

    for (const workspaceId of getWikiEmbedWorkspaceIds(previousTab)) {
      void window.service.view.setViewBounds(workspaceId, WindowNames.main, undefined).catch((error: unknown) => {
        void window.service.native.log('warn', 'TabContentArea: failed to clear wiki embed bounds on tab switch', {
          workspaceId,
          error: String(error),
        });
      });
    }
  }, [activeTabId]);

  const activeTab = tabs.find(tab => tab.id === activeTabId);

  useEffect(() => {
    if (!initialized || activeTab || openingConversation.current) return;
    openingConversation.current = true;
    setShowTabControls(false);
    void addTab(TabType.CHAT, { agentDefId: getDefaultAgentDefinitionId() })
      .catch((error: unknown) => {
        void window.service.native.log('error', 'Failed to open the default conversation', { error });
      })
      .finally(() => {
        openingConversation.current = false;
        setShowTabControls(true);
      });
  }, [initialized, activeTab, addTab]);

  // Render tab content
  if (activeTab) {
    return (
      <ContentContainer>
        <TabContentView tab={activeTab} />
      </ContentContainer>
    );
  }

  return (
    <ContentContainer>
      {showTabControls && (
        <FallbackHeader>
          <TabListDropdown />
        </FallbackHeader>
      )}
    </ContentContainer>
  );
};
