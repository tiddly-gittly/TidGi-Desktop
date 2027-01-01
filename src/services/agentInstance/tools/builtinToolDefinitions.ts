import type { ToolDefinition } from 'memeloop';

import { alarmClockDefinition } from './alarmClock';
import { askQuestionDefinition } from './askQuestion';
import { backlinksDefinition } from './backlinks';
import { conversationPurgeDefinition, conversationTrashDefinition } from './conversationTrash';
import type { DesktopAction } from './defineToolDefinition';
import { editAgentDefinitionDefinition } from './editAgentDefinition';
import { editTiddlerDefinition } from './editTiddler';
import { folderListDefinition } from './folderList';
import { getErrorsDefinition } from './getErrors';
import { gitToolDefinition } from './git';
import { listTiddlersDefinition } from './listTiddlers';
import { mcpDefinition } from './modelContextProtocol';
import { recentDefinition } from './recent';
import { runChildAgentDefinition } from './spawnAgent';
import { tocDefinition } from './toc';
import { conversationGetDefinition, updateConversationIdentityDefinition } from './updateConversationIdentity';
import { webFetchDefinition } from './webFetch';
import { wikiCreateDefinition } from './wikiCreate';
import { wikiInvokeTiddlerDefinition } from './wikiInvokeTiddler';
import { wikiOperationDefinition } from './wikiOperation';
import { wikiSearchDefinition } from './wikiSearch';
import { workspacesListDefinition } from './workspacesList';
import { zxScriptDefinition } from './zxScript';

/** Pure definitions. Importing this module never mutates a Core registry. */
export const desktopBuiltinToolDefinitions: readonly (ToolDefinition & { execute?: DesktopAction })[] = Object.freeze([
  wikiSearchDefinition,
  wikiOperationDefinition,
  wikiInvokeTiddlerDefinition,
  workspacesListDefinition,
  wikiCreateDefinition,
  folderListDefinition,
  gitToolDefinition,
  mcpDefinition,
  alarmClockDefinition,
  conversationTrashDefinition,
  conversationPurgeDefinition,
  conversationGetDefinition,
  updateConversationIdentityDefinition,
  editAgentDefinitionDefinition,
  askQuestionDefinition,
  backlinksDefinition,
  tocDefinition,
  recentDefinition,
  listTiddlersDefinition,
  getErrorsDefinition,
  zxScriptDefinition,
  webFetchDefinition,
  runChildAgentDefinition,
  editTiddlerDefinition,
]);
