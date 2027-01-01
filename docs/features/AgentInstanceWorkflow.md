# How Desktop runs a Persona

Choose a **Persona** (身份) to set the assistant's instructions. Its `workflow` selects one MJS module. Several Personas can share the same module. Editing instructions does not require making another workflow or granting tools.

## From a preset to a conversation

The [definition service](../../src/services/agentDefinition/index.ts) reads built-ins from `getBuiltinPersonas()`. An executable Persona can be as small as:

```json
{
  "id": "team:reviewer",
  "name": "Reviewer",
  "description": "Check a report against its sources.",
  "workflow": { "kind": "builtin", "id": "builtin:agent-tool-loop/default" },
  "contributions": {
    "prompts": [{ "id": "system", "role": "system", "text": "Flag unsupported claims." }]
  }
}
```

An `AgentDefinition` is a Persona with optional host fields. Desktop can bind a model, local tool policy and workflow inputs to the definition or the current conversation. Share only the Persona. Neither a model route nor a tool grant belongs in its prompt tree.

For a [Wiki workflow](../../src/services/agentDefinition/wikiWorkflowSource.ts), put both `tags: $:/tags/AI/Workflow` and `ai-workflow: mjs@1` on the saved declaration tiddler. Discovery checks the [protocol marker](../../src/services/agentDefinition/wikiWorkflowProtocol.ts) before reading the JSON body or following `entry` to another tiddler. See the [runnable Wiki example](https://memeloop-online.github.io/memeloop/en/wiki).

The [workflow picker](../../src/services/agentDefinition/workflowChoices.ts) groups equivalent choices and prefers the current binding. Choosing a Wiki workflow requires [consent to the source](../../src/services/agentDefinition/wikiWorkflowConsent.ts) in the current workspace. A tiddler's description of its permissions does not grant them. When a source changes, review the new snapshot before running it.

## Declare a Wiki workflow

Put both the tag and the exact `ai-workflow` field on the declaration tiddler. Here is an [importable example](../../features/fixtures/wiki-workflow.tid):

```text
title: Review example
tags: $:/tags/AI/Workflow
ai-workflow: mjs@1
caption: Review
type: text/plain

export default function run(ctx) {
  ctx.finish("Review complete");
}
```

The declaration can instead reference a script via `entry` and JSON settings via `metadata`. A marker in the JSON, script or referenced tiddler does not count. The marker only makes the workflow discoverable. Desktop still asks for native approval and rechecks the exact source, its origins and the workspace before binding it.

## Resolve one turn

1. The [instance service](../../src/services/agentInstance/index.ts) identifies the conversation and its executor. For local execution the [Desktop runtime](../../src/services/agentInstance/runtime/runtime.ts) resolves the definition for that conversation. The main tree is inherited when absent and replaced when supplied, including `[]`. Named trees, workflow settings and text inputs are resolved by key. See [editing and preview](../internal/PromptTreeNavigation.md).
2. The [policy resolver](../../src/services/agentDefinition/toolPolicy.ts) combines [Desktop handler options](../../src/services/agentDefinition/desktopToolDefaults.ts) with definition and conversation policy. `toolPolicy.allowedTools` selects native tools. Conversation selections can narrow that list. `disabledTools` exclusions accumulate, and `options` is keyed by the registered tool ID. Neither a checkbox nor approval of one call can lift a host denial.
3. The workflow controls iteration. With script discovery active, the default workflow advertises `run-tool-script` to the model. Its module can use `await tools.tree()` for groups and counts, `await tools.tree('wiki')` to browse a group or `await tools.search('wiki')` for ranked matches. Inspect arguments with `await tools.describe(name)` or call a known tool directly with `await tools.call(name, args)`. Native disclosure instead supplies individual schemas. The [host registry](../../src/services/agentInstance/runtime/toolRegistry.ts) and active Wiki supply operations; the executor checks access again at dispatch.
4. Core records the user turn, structured tool calls, tool results and replies. Use the runtime's `runId` to follow [progress and terminal state](../../src/services/agentInstance/runtime/observeRun.ts). Streaming text is provisional. Stop the run on its owning executor; closing the view does not undo completed actions.

## Conversation Wikis and folders (Desktop 0.23.0)

Choose a default Wiki and working folder for a conversation, or attach additional Wikis and folders without changing either default. Each location keeps its device ID, so a Wiki or path on a paired device stays distinct from one with the same ID or path on this computer. Changing the location does not move execution to another device.

Open a Wiki alongside the chat to read or edit it on its host. Opening another Wiki reuses the split. If the other pane held a different kind of tab, Desktop keeps that tab in the background.

`conversation-get` reads these locations from conversation metadata, not message text. `conversation-update` can replace the attached `resources` list; pass `[]` to clear it without resetting the defaults.

## Hand off context through linked Wiki notes

In workflow preferences, enable linked handoff notes and choose a writable main folder Wiki. Before resetting context, the agent uses the normal `tiddler-search`, `tiddler-read` and `tiddler-put` tools to find, read and maintain linked notes. Each call must use the selected `workspaceId`. If the workflow cannot verify that it can recover context from those notes in that Wiki, it keeps a short summary in the active context (the **hot summary**). Desktop does not automatically save that summary to the Wiki. The notes follow the workspace's sharing and sync settings.

The MJS declares `noteHandoff` as a boolean requiring `knowledge.readWrite` and `knowledgeWorkspaceId` as a `select` without static options. Desktop supplies the choices and [checks the saved ID and tool policy](../../src/services/agentInstance/workflowSettings.ts) when resolving settings. Persona and conversation settings can opt out, but cannot opt in or change the target. A missing, mismatched, hibernated or unwritable Wiki, a disabled tool or a required confirmation turns handoff off and withholds the ID. Never substitute the active, conversation-bound or only available Wiki.

## Where to make a change

- **Voice, examples or review rules:** edit `contributions.prompts` or a selected `contributions.promptTrees` entry. Save workflow-declared scalar settings in `contributions.settings`.
- **A brief typed for one chat:** save it under the action ID in `workflowInputs`, alongside `contributions` and `toolPolicy`. Do not write it back into the preset.
- **Which tools can run:** adjust the host or conversation policy. Keep approvals in the trusted main process and credentials out of prompts and synced chat history.
- **Ordering or delegation:** check `await ctx.tools.search('agent-delegate')` in the workflow. When available, `await ctx.tools.call('agent-delegate', { profileId, prompt })` runs one child. Use `Promise.all` for independent work or `for...of` with `await` for dependencies. This workflow catalog is distinct from tools exposed to the model. See the [MemeLoop workflow guide](https://memeloop-online.github.io/memeloop/en/workflows).
