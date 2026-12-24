import { withAgentTransaction } from '@/services/database/agentTransaction';
import { resolveConversationLink } from '@/services/deepLink/conversationLink';
import type { Database } from 'better-sqlite3';
import {
  type ConversationInbox,
  type ConversationInboxCoordinator,
  type ConversationInboxCoordinatorOptions,
  type ConversationInboxLifecycle,
  createConversationInboxCoordinator,
  createSqliteConversationInboxStore,
} from 'memeloop';
import type { DataSource } from 'typeorm';

export type DesktopInboxLifecycle = ConversationInboxLifecycle;

/** Bind the shared coordinator to Desktop's existing SQLite connection and transaction lock. */
export class DesktopConversationInbox implements ConversationInbox {
  public readonly resolveLink = resolveConversationLink;
  private readonly coordinator: ConversationInboxCoordinator;
  public constructor(options: Omit<ConversationInboxCoordinatorOptions, 'store'> & { dataSource: DataSource }) {
    const database = (options.dataSource.driver as unknown as { databaseConnection: Database }).databaseConnection;
    const store = createSqliteConversationInboxStore({ database, principalId: 'local-user', transaction: work => database.transaction(work)() });
    this.coordinator = createConversationInboxCoordinator({
      ...options,
      store: {
        ...store,
        appendDeliveryIfAbsent: delivery => withAgentTransaction(options.dataSource, () => store.appendDeliveryIfAbsent(delivery)),
        freezeBatch: input => withAgentTransaction(options.dataSource, () => store.freezeBatch(input)),
      },
    });
  }
  public deliverMention(input: Parameters<ConversationInboxCoordinator['deliverMention']>[0]): Promise<void> {
    return this.coordinator.deliverMention(input);
  }
  public send(input: Parameters<ConversationInbox['send']>[0]) {
    return this.coordinator.send(input);
  }
  public readMessages(input: Parameters<ConversationInbox['readMessages']>[0]) {
    return this.coordinator.readMessages(input);
  }
  public freeze(input: Parameters<ConversationInbox['freeze']>[0]) {
    return this.coordinator.freeze(input);
  }
  public restore(onError?: (error: unknown) => void): Promise<void> {
    return this.coordinator.restore(onError);
  }
  public dispose(): void {
    this.coordinator.dispose();
  }
}
