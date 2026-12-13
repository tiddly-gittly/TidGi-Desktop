import { When } from '@cucumber/cucumber';
import assert from 'node:assert/strict';
import type { ApplicationWorld } from './application';

// The main sidebar no longer exists at this boundary. Dispatch the same service
// operation through mini, proving that the target cannot reuse an existing view.
When('I switch to the viewless hibernated workspace {string} from the mini window while main is closed', async function(this: ApplicationWorld, name: string) {
  assert(this.mainWindow?.isClosed(), 'The main BrowserWindow must be destroyed before waking the wiki');
  const mini = await this.getWindow('tidgiMiniWindow');
  assert(mini, 'Mini window must keep the application alive');
  await mini.evaluate(async (workspaceName) => {
    const workspaces = await window.service.workspace.getWorkspacesAsList();
    const target = workspaces.find(workspace => workspace.name === workspaceName && !workspace.pageType);
    if (!target || !('hibernated' in target) || !target.hibernated) throw new Error('Target wiki must be hibernated before the wake');
    const views = await window.service.view.getViewsInfo();
    if (views.some(view => view.workspaceID === target.id && !view.isDestroyed)) {
      throw new Error('Target wiki unexpectedly has a live view before the wake');
    }
    await window.service.workspaceView.setActiveWorkspaceView(target.id);
    const updated = await window.service.workspace.get(target.id);
    if (!updated?.active || !('hibernated' in updated) || updated.hibernated) throw new Error('Target wiki did not become active and awake');
  }, name);
});
