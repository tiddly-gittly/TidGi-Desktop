import { Box, Typography } from '@mui/material';
import { styled } from '@mui/material/styles';
import { TabListDropdown } from '../components/TabBar/TabListDropdown';
import { useTabStore } from '../store/tabStore';
import { TabType } from '../types/tab';

import { TabContentView } from './TabContentView';
import { SplitViewTabContent } from './TabTypes/SplitViewTabContent';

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

export const TabContentArea: React.FC = () => {
  const { tabs, activeTabId } = useTabStore();
  const activeTab = tabs.find(tab => tab.id === activeTabId);

  // Keep the left chat mounted when a Wiki is opened alongside it. Only the
  // native Wiki view owns its bounds; remote IDs must never affect local views.
  if (activeTab?.type === TabType.CHAT || activeTab?.type === TabType.SPLIT_VIEW) {
    return (
      <ContentContainer>
        {activeTab.type === TabType.SPLIT_VIEW && (
          <FallbackHeader>
            <TabListDropdown />
            <Typography variant='body2' noWrap>{activeTab.title}</Typography>
          </FallbackHeader>
        )}
        <SplitViewTabContent tab={activeTab} />
      </ContentContainer>
    );
  }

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
      <FallbackHeader>
        <TabListDropdown />
      </FallbackHeader>
    </ContentContainer>
  );
};
