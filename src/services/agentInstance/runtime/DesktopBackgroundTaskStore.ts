import { withAgentTransaction } from '@/services/database/agentTransaction';
import type { Database } from 'better-sqlite3';
import { type BackgroundLedger, type BackgroundTaskStore, createSqliteBackgroundTaskStore } from 'memeloop';
import type { DataSource } from 'typeorm';

export class DesktopBackgroundTaskStore implements BackgroundTaskStore {
  private readonly store: BackgroundTaskStore;

  public constructor(dataSource: DataSource) {
    this.store = createSqliteBackgroundTaskStore({
      transaction: (_mode, work) =>
        withAgentTransaction(dataSource, async () => {
          const { databaseConnection } = dataSource.driver as unknown as { databaseConnection: Database };
          return work(databaseConnection);
        }),
    });
  }

  public listConversationIds(): Promise<string[]> {
    return this.store.listConversationIds();
  }

  public load(conversationId: string): Promise<BackgroundLedger | undefined> {
    return this.store.load(conversationId);
  }

  public commit(ledgers: BackgroundLedger[]): Promise<void> {
    return this.store.commit(ledgers);
  }
}
