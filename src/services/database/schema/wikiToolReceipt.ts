import { Column, Entity, PrimaryColumn } from 'typeorm';

export type WikiToolRejection = 'rpc_permission_denied' | 'rpc_resource_not_found';

/** Device-local receipts are deliberately separate from replicated conversation events. */
@Entity('wiki_tool_receipts')
export class WikiToolReceiptEntity {
  @PrimaryColumn()
  conversationId!: string;
  @PrimaryColumn()
  peerId!: string;
  @PrimaryColumn()
  runId!: string;
  @PrimaryColumn()
  callId!: string;
  /** Includes the workspace and parent; neither may create a second claim for this call. */
  @Column()
  inputDigest!: string;
  /** Older rows lack a verified workspace binding. Never infer a successful replay from them. */
  @Column({ type: 'text', default: 'unknown' })
  status!: 'pending' | 'completed' | 'rejected' | 'unknown';
  @Column({ type: 'text', nullable: true })
  rejectionCode!: WikiToolRejection | null;
  @Column({ type: 'text', nullable: true })
  result!: string | null;
}
