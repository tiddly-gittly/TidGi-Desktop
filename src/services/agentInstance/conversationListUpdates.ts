import { BehaviorSubject, type Observable } from 'rxjs';
import type { DataSource, EntityManager, EntitySubscriberInterface, QueryRunner, TransactionCommitEvent, TransactionRollbackEvent } from 'typeorm';

const updates = new WeakMap<DataSource, BehaviorSubject<null>>();
const dirtyTransactions = new WeakSet<QueryRunner>();

function channel(dataSource: DataSource): BehaviorSubject<null> {
  let subject = updates.get(dataSource);
  if (!subject) {
    subject = new BehaviorSubject<null>(null);
    updates.set(dataSource, subject);
    const subscriber: EntitySubscriberInterface = {
      afterTransactionCommit(event: TransactionCommitEvent): void {
        if (event.queryRunner.isTransactionActive) return;
        if (dirtyTransactions.delete(event.queryRunner)) subject!.next(null);
      },
      afterTransactionRollback(event: TransactionRollbackEvent): void {
        if (!event.queryRunner.isTransactionActive) dirtyTransactions.delete(event.queryRunner);
      },
    };
    dataSource.subscribers.push(subscriber);
  }
  return subject;
}

/** Payload-free invalidations; renderers reread their bounded directory page. */
export function observeConversationListUpdates(dataSource: DataSource): Observable<null> {
  return channel(dataSource).asObservable();
}

/** Called only after the durable directory revision was changed successfully. */
export function markConversationListChanged(manager: EntityManager): void {
  const subject = channel(manager.dataSource);
  if (manager.queryRunner?.isTransactionActive) dirtyTransactions.add(manager.queryRunner);
  else subject.next(null);
}
