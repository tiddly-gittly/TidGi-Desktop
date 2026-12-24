import type { WikiOffering } from '@services/agentDefinition/wikiWorkflowSource';
import { Column, Entity, ForeignKey, PrimaryColumn } from 'typeorm';
import { ConversationWorkspaceChoiceEntity } from './conversationEditing';

/** Local consent and the exact source used for a running turn, never replicated as conversation events. */
@Entity('wiki_workflow_bindings')
export class WikiWorkflowBindingEntity {
  @PrimaryColumn()
  @ForeignKey(() => ConversationWorkspaceChoiceEntity, { onDelete: 'CASCADE' })
  conversationId!: string;

  @Column()
  definitionId!: string;

  @Column({ type: 'varchar', nullable: true })
  definitionEventId!: string | null;

  @Column()
  workspaceId!: string;

  @Column({ type: 'integer' })
  workspaceRevision!: number;

  @Column()
  peerId!: string;

  @Column({ unique: true })
  moduleName!: string;

  @Column({ type: 'simple-json' })
  snapshot!: WikiOffering;

  @Column({ type: 'varchar', nullable: true })
  pinnedRun!: string | null;
}
