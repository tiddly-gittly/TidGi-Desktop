import type { ConversationEvent } from 'memeloop';
import type { ElectronApplication } from 'playwright';
import { AgentChannel } from '../../src/constants/channels';

/** Test-driver-only call to the main-process sync service; no renderer API is added. */
export async function insertConversationFixture(app: ElectronApplication, events: ConversationEvent[]): Promise<void> {
  await app.evaluate(async ({ ipcMain }, input) => {
    // Use the registered service handler in the running app, preserving its
    // database transaction, projections and observable invalidations. The
    // synthetic reply endpoint exists only inside this Playwright evaluation.
    await new Promise<void>((resolve, reject) => {
      const sender = {
        once() {},
        removeListener() {},
        send(_channel: string, response: { type: string; error?: string }) {
          if (response.type === 'error') reject(new Error(response.error ?? 'Conversation fixture insertion failed'));
          else if (response.type === 'result') resolve();
        },
      };
      const handled = ipcMain.emit(input.channel, { sender }, {
        type: 'apply',
        propKey: 'insertConversationEventsIfAbsent',
        args: [input.events],
      }, 'e2e-conversation-fixture');
      if (!handled) reject(new Error('Agent service is not registered'));
    });
  }, { channel: AgentChannel.instance, events });
}
