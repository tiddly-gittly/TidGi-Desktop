import { Box } from '@mui/material';
import { styled } from '@mui/material/styles';
import { memo, useLayoutEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';

import { useTabStore } from '../../store/tabStore';
import { type IChatTab, type ISplitViewTab, type TabItem, TabType } from '../../types/tab';
import { TabContentView } from '../TabContentView';

const minimum = 20;
const maximum = 80;
const clamp = (value: number) => Number.isFinite(value) ? Math.max(minimum, Math.min(maximum, value)) : 50;

const Container = styled(Box)`
  display: flex;
  flex-direction: column;
  height: 100%;
  width: 100%;
  position: relative;
  overflow: hidden;
  background-color: ${props => props.theme.palette.background.paper};
`;

const SplitViewContainer = styled(Box)`
  display: grid;
  width: 100%;
  height: 100%;
  grid-template-columns: minmax(0, 1fr);
  grid-template-rows: minmax(0, 1fr);
  position: relative;
  &[data-paired] {
    grid-template-columns: var(--split-ratio) minmax(0, 1fr);
  }
  &[data-dragging]::after {
    content: '';
    position: absolute;
    inset: 0;
    z-index: 9;
    cursor: col-resize;
    user-select: none;
  }
`;

const SplitViewPane = styled(Box)`
  height: 100%;
  box-sizing: border-box;
  overflow: hidden;
  &[data-split] {
    padding: 4px;
  }
`;

const Pane = memo(function Pane({ tab, isSplitView }: { tab: TabItem; isSplitView: boolean }) {
  return (
    <SplitViewPane data-split={isSplitView || undefined}>
      <TabContentView tab={tab} isSplitView={isSplitView} />
    </SplitViewPane>
  );
});

const Divider = styled(Box)`
  position: absolute;
  top: 0;
  bottom: 0;
  width: 6px;
  background-color: ${props => props.theme.palette.divider};
  cursor: col-resize;
  touch-action: none;
  user-select: none;
  -webkit-app-region: no-drag;
  z-index: 10;
  left: calc(var(--split-ratio) - 3px);
  [data-dragging] > &, &:focus-visible {
    background-color: ${props => props.theme.palette.primary.main};
  }
`;

export function SplitViewTabContent({ tab }: { tab: ISplitViewTab | IChatTab }) {
  const { t } = useTranslation('agent');
  const updateSplitRatio = useTabStore(state => state.updateSplitRatio);
  const gridReference = useRef<HTMLDivElement>(null);
  const dividerReference = useRef<HTMLDivElement>(null);
  const isSplitView = tab.type === TabType.SPLIT_VIEW;
  const childTabs = isSplitView ? tab.childTabs : [tab];
  const ratio = isSplitView ? clamp(tab.splitRatio) : 50;
  const leftId = childTabs[0]?.id;
  const rightId = childTabs[1]?.id;

  useLayoutEffect(() => {
    const grid = gridReference.current;
    const divider = dividerReference.current;
    if (!grid || !divider) return;

    // Keep the preview off the React/store path. Both panes retain their DOM and
    // native embeds can follow the grid through their existing ResizeObservers.
    let current = ratio;
    const preview = (value: number) => {
      current = clamp(value);
      grid.style.setProperty('--split-ratio', `${current}%`);
      divider.setAttribute('aria-valuenow', String(current));
    };
    preview(ratio);
    const commit = () => {
      void updateSplitRatio(current).then(() => window.service.workspaceView.realignActiveWorkspace());
    };

    let cancelDrag: (() => void) | undefined;
    const start = (event: PointerEvent) => {
      if (cancelDrag || event.button !== 0 || (event.pointerType === 'touch' && !event.isPrimary)) return;
      const width = grid.getBoundingClientRect().width;
      if (width <= 0) return;
      event.preventDefault();
      divider.focus({ preventScroll: true });
      const { pointerId, clientX } = event;
      const initial = current;
      const controller = new AbortController();
      const options = { capture: true, signal: controller.signal };
      grid.dataset.dragging = 'true';

      // The overlay covers iframes, but a native WebContentsView sits above the
      // renderer. Capture on the exposed 6px gutter before the pointer leaves it.
      try {
        divider.setPointerCapture(pointerId);
      } catch {
        // Window listeners still handle a drag within the renderer.
      }

      const finish = (save: boolean) => {
        controller.abort();
        cancelDrag = undefined;
        delete grid.dataset.dragging;
        if (divider.hasPointerCapture?.(pointerId)) divider.releasePointerCapture(pointerId);
        if (!save) preview(initial);
        else if (current !== initial) commit();
      };
      cancelDrag = () => {
        finish(false);
      };
      const cancelPointer = (pointer: PointerEvent) => {
        if (pointer.pointerId === pointerId) finish(false);
      };
      window.addEventListener('pointermove', pointer => {
        if (pointer.pointerId !== pointerId) return;
        // A native sibling can receive the release without notifying this renderer.
        if (pointer.pointerType === 'mouse' && !(pointer.buttons & 1)) {
          finish(false);
          return;
        }
        preview(initial + (pointer.clientX - clientX) * 100 / width);
      }, options);
      window.addEventListener('pointerup', pointer => {
        if (pointer.pointerId === pointerId) finish(true);
      }, options);
      window.addEventListener('pointercancel', cancelPointer, options);
      divider.addEventListener('lostpointercapture', cancelPointer, options);
      window.addEventListener('blur', cancelDrag, { signal: controller.signal });
    };
    const adjust = (event: KeyboardEvent) => {
      if (cancelDrag || (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight')) return;
      event.preventDefault();
      const next = clamp(current + (event.key === 'ArrowLeft' ? -1 : 1));
      if (next === current) return;
      preview(next);
      commit();
    };
    divider.addEventListener('pointerdown', start);
    divider.addEventListener('keydown', adjust);
    return () => {
      cancelDrag?.();
      divider.removeEventListener('pointerdown', start);
      divider.removeEventListener('keydown', adjust);
      grid.style.removeProperty('--split-ratio');
    };
  }, [tab.id, leftId, rightId, ratio, updateSplitRatio]);

  return (
    <Container>
      <SplitViewContainer ref={gridReference} data-paired={childTabs.length > 1 || undefined} data-testid='split-view-container'>
        {childTabs.slice(0, 2).map(child => <Pane key={child.id} tab={child} isSplitView={isSplitView} />)}
        {childTabs.length === 0 && <Box sx={{ p: 2 }}>{t('SplitView.NoTabs')}</Box>}
        {childTabs.length > 1 && (
          <Divider
            ref={dividerReference}
            role='separator'
            tabIndex={0}
            aria-label={t('Tab.Title.SplitView')}
            aria-orientation='vertical'
            aria-valuemin={minimum}
            aria-valuemax={maximum}
            aria-valuenow={ratio}
          />
        )}
      </SplitViewContainer>
    </Container>
  );
}
