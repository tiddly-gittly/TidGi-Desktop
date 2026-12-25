import type { TabItem } from '../../types/tab';

/** The landing tab must be the first entry in both tab switchers. */
export function tabsInDisplayOrder(tabs: readonly TabItem[]): TabItem[] {
  return [...tabs].sort((a, b) => Number(b.isPinned) - Number(a.isPinned) || b.createdAt - a.createdAt);
}
