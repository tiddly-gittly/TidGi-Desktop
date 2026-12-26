# Edit and inspect Persona prompt trees

Open the conversation's prompt preview to compare a prepared request with the last recorded request, when available. A preview uses the current inputs. It does not change what was sent or rerun a tool. For the surrounding execution path see [How Desktop runs a Persona](../features/AgentInstanceWorkflow.md).

## Find the editable source

The [editor](../../src/pages/Agent/components/PromptEditor.tsx) shows the main tree and named trees separately. Select the tree you intend to change. A node ID identifies a node within that tree, not an array index or an ID shared across every tree. The form reveals the requested source and acknowledges it through `onFieldReveal`. A tool-policy target focuses the corresponding checkbox. Generated messages and retained summaries need not have an editable Persona source.

In [code mode](../../src/pages/Agent/adapters/components/PromptPreviewDialog/EditView.tsx), enter the selected tree's **array of nodes**, not the entire definition. For example:

```json
[
  {
    "id": "review",
    "role": "system",
    "text": "Check the report.",
    "children": [
      { "id": "evidence", "text": "\nCite evidence for each finding." },
      { "id": "example", "role": "user", "text": "Which claims need sources?" }
    ]
  }
]
```

`evidence` continues its parent's message. `example` starts another message. Setting `enabled: false` on `review` skips its whole subtree. Invalid JSON remains a draft and cannot be saved.

The [editor state](../../src/pages/Agent/personaConfig.ts) resolves inherited values for display. An omitted tree inherits its definition; `[]` deliberately clears only that tree.

Check the selected MJS module's `capabilities.promptTemplate` if a saved rule is missing from the preview. The default `['persona', 'toolGuides']` selects the main tree (`contributions.prompts`) and the tool-guide slot. To include `contributions.promptTrees.rules`, use `['persona', 'persona:rules', 'toolGuides']`. The main `persona` segment must appear exactly once.

## Inspect tool selection separately

The [catalog hook](../../src/pages/Agent/adapters/hooks/useConversationToolGroups.ts) refreshes group IDs when the workspace or workflow changes, without replacing unsaved text. For local execution the [editor helpers](../../src/pages/Agent/promptEditorConfig.ts) combine runtime IDs with the definition and conversation policy. A known group such as `wikiSearch` represents its registered calls; one disabled call can leave a group partially selected. For paired execution use the remote executor's groups.

Persist actual IDs in `toolPolicy.disabledTools`, never translated labels or a copy of the discovered catalog. A tool missing from a native request may still be available to the model's script. Consult the executor's discovery results and [policy](../../src/services/agentDefinition/toolPolicy.ts) before changing the prompt.

## Save and verify

- Saving a draft applies the conversation override and refreshes the preview. Save or discard the draft before switching Persona.
- For a prompt change, **先压缩再生效** is available when the host supplies the operation. [The instance service](../../src/services/agentInstance/index.ts) checks for an idle, locally executed conversation and calls `runtime.compactBeforeEdit`. It compacts the old context first, then rechecks the conversation and expected definition before applying the edit. If compaction fails, keep the old configuration and the user's draft.
- A tool-only change does not offer or require compaction. Verify the checkbox state after reopening the editor. With script discovery active, changing child tools need not change the model's request prefix.

See the [editor tests](../../src/pages/Agent/adapters/components/PromptPreviewDialog/__tests__/EditView.test.tsx) and [request comparisons](../../src/pages/Agent/adapters/components/PromptPreviewDialog/__tests__/RequestComparison.test.tsx).
