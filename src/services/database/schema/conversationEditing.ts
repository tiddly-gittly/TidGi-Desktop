import type { AgentDeviceRpcRunTurnRequest, ChatMessage } from 'memeloop';
import { Column, Entity, Index, PrimaryColumn, VersionColumn } from 'typeorm';

@Entity('conversation_edit_drafts')
export class ConversationEditDraftEntity {
  @PrimaryColumn()
  conversationId!: string;
  @PrimaryColumn()
  messageId!: string;
  @Column({ type: 'text', nullable: true })
  text!: string | null;
  @Column({ type: 'integer' })
  revision!: number;
}

@Entity('conversation_branches')
@Index('IDX_conversation_branch_root', ['rootConversationId', 'rootMessageId', 'createdAt'])
export class ConversationBranchEntity {
  @PrimaryColumn()
  variantConversationId!: string;
  @PrimaryColumn()
  variantMessageId!: string;
  @Column()
  rootConversationId!: string;
  @Column()
  rootMessageId!: string;
  @Column({ type: 'integer' })
  createdAt!: number;
}

@Entity('conversation_forks')
export class ConversationForkEntity {
  @PrimaryColumn()
  requestId!: string;
  @Column({ unique: true })
  targetConversationId!: string;
  @Column()
  replacementMessageId!: string;
  @Column()
  payloadDigest!: string;
  @Column({ type: 'text' })
  replacementText!: string;
  /** Full source user message retains authorized attachments for the new run. */
  @Column({ type: 'simple-json' })
  source!: ChatMessage;
  /** Only Wiki submissions use this outbox. Tab and RPC forks stay null. */
  @Column({ type: 'varchar', nullable: true, unique: true })
  wikiPendingSource!: string | null;
  @Column({ type: 'simple-json', nullable: true })
  wikiSubmission!: {
    origin: string;
    executionPeerId: string;
    draftRevision: number;
    request?: AgentDeviceRpcRunTurnRequest;
    runId?: string;
    finished?: boolean;
  } | null;
}

@Entity('conversation_workspace_choices')
export class ConversationWorkspaceChoiceEntity {
  @PrimaryColumn()
  conversationId!: string;
  @Column({ type: 'varchar', nullable: true })
  workspaceId!: string | null;
  /** A manual choice (including "no workspace") stays pinned even on an unused landing tab. */
  @Column({ default: false })
  pinned: boolean = false;
  /** Returning to the same Wiki after a workspace switch is a new selection. */
  @VersionColumn({ default: 1 })
  revision!: number;
}
