Feature: Agent Workflow - Tool Usage and Multi-Round Conversation
  As a user
  I want to use an intelligent agent to search wiki content
  So that I can get AI-powered explanations of wiki entries

  Background:
    Given I add test ai settings
    # Start mock OpenAI server with no rules - rules will be added per scenario
    And I have started the mock OpenAI server without rules
    Then I launch the TidGi application
    And I wait for the page to load completely
    And I wait for "workspace initialization" log marker "[test-id-ALL_WORKSPACE_VIEW_INITIALIZED]"
    And I click on an "agent workspace" element with selector "[data-testid='workspace-agent']"
    Then I should see a "message input box" element with selector "[data-testid='agent-message-input']"

  @agent @mockOpenAI @workflowSendMode
  Scenario: The idle workflow offers one ordinary send and a one-shot compact-first send
    Given I add mock OpenAI responses:
      | response                   | stream |
      | EMPTY_HISTORY_COMPACT_SENT | false  |
      | Saved progress summary     | false  |
      | CONTINUED_FROM_SUMMARY     | false  |
    When I type "First draft without history" in "chat input" element with selector "[data-testid='agent-message-input']"
    And I click on a "send options" element with selector "[data-testid='agent-send-mode-button']"
    Then I should see a "normal default" element with selector "[data-testid='agent-send-mode-supplement'][aria-checked='true']"
    And I should not see a "redundant queue mode" element with selector "[data-testid='agent-send-mode-queue']"
    And I should not see an "idle interrupt" element with selector "[data-testid='agent-send-mode-interrupt']"
    When I click on a "compact before sending" element with selector "[data-testid='agent-send-mode-compactFirst']"
    Then I should see "EMPTY_HISTORY_COMPACT_SENT" text in "[data-testid='message-bubble']" or its frames
    And I should see a "completed first turn" element with selector "[data-testid='agent-send-button'][aria-label='继续生成']:enabled"
    When I type "The next draft" in "chat input" element with selector "[data-testid='agent-message-input']"
    And I click on a "send options" element with selector "[data-testid='agent-send-mode-button']"
    Then I should see a "restored default" element with selector "[data-testid='agent-send-mode-supplement'][aria-checked='true']"
    And I hover on a "compact before sending" element with selector "[data-testid='agent-send-mode-compactFirst']"
    And I capture the current window as "workflow-send-menu.png"
    When I click on a "compact before sending" element with selector "[data-testid='agent-send-mode-compactFirst']"
    Then I should see "CONTINUED_FROM_SUMMARY" text in "[data-testid='message-bubble']" or its frames
    And I should see a "completed second turn" element with selector "[data-testid='agent-send-button'][aria-label='继续生成']:enabled"
    And the last AI request user message should contain "The next draft"
    And the last AI request should not contain "EMPTY_HISTORY_COMPACT_SENT"

  @agent @mockOpenAI @agentSelectorRings
  Scenario: Open the arc picker from a compact summary and use a filtered model for the next message
    When I click on a "settings button" element with selector "#open-preferences-button"
    And I switch to "preferences" window
    And I click on an "agent settings section" element with selector "[data-testid='preference-section-aiAgent']"
    Then I should see a "classic selectors by default" element with selector "select[aria-label='模型选择器样式']:has(option[value='dropdowns']:checked)"
    When I focus on a "selector style" element with selector "select[aria-label='模型选择器样式']"
    And I press "ArrowDown" key
    And I press "Enter" key
    Then I should see a "ring style" element with selector "select[aria-label='模型选择器样式']:has(option[value='rings']:checked)"
    When I close "preferences" window
    And I switch to "main" window
    Then I should see a "current model" element with selector "[data-testid='agent-selector-trigger'] [data-testid='model-selector-button-value']:has-text('test-model')"
    And I should see a "current workspace" element with selector "[data-testid='agent-selector-trigger'] [data-testid='conversation-workspace-select-value']:has-text('wiki')"
    And I should see a "current device" element with selector "[data-testid='agent-selector-trigger'] [data-testid='conversation-execution-target-select-value']:has-text('此设备')"
    And I should not see an "open picker" element with selector "[data-testid='agent-selector-rings']"
    And I capture the current window as "agent-summary.png"
    # Only Preferences can edit provider accounts. Keep the live conversation open.
    When I click on a "settings button" element with selector "#open-preferences-button"
    And I switch to "preferences" window
    Given the test model has catalog metadata:
      """
      {"reasoningEfforts":["low","high"]}
      """
    When I close "preferences" window
    And I switch to "main" window
    Then I should see a "reasoning effort summary" element with selector "[data-testid='conversation-reasoning-effort-value']"
    When I click on a "selection summary" element with selector "[data-testid='agent-selector-trigger']"
    Then I should see a "workspace arc" element with selector "[data-testid='conversation-workspace-select-wheel']"
    And I should see an "execution device arc" element with selector "[data-testid='conversation-execution-target-select-wheel']"
    When I click on a "high effort stop" element with selector "[data-testid='conversation-reasoning-effort-wheel'] [role='option']:has-text('高')"
    Then I should see a "selected effort" element with selector "[data-testid='conversation-reasoning-effort-value']:has-text('高')"
    And I capture the current window as "agent-rings.png"
    When I type "speech" in "model search" element with selector "[data-testid='model-selector-button'] input"
    Then I should see a "matching model" element with selector "[data-testid='model-selector-listbox'] [role='option']:has-text('test-speech-model')"
    And I should not see an "unrelated model" element with selector "[data-testid='model-selector-listbox'] [role='option']:has-text('test-embedding-model')"
    And I capture the current window as "agent-ring-search.png"
    When I click on a "matching model" element with selector "[data-testid='model-selector-listbox'] [role='option']:has-text('test-speech-model')"
    Then I should see a "selected model on the arc" element with selector "[data-testid='model-selector-button-wheel'] [aria-selected='true']:has-text('test-speech-model')"
    And I click on a "done button" element with selector "[data-testid='agent-selector-done']"
    Then I should see a "changed model" element with selector "[data-testid='agent-selector-trigger'] [data-testid='model-selector-button-value']:has-text('test-speech-model')"
    And I should not see a "reasoning effort for the speech model" element with selector "[data-testid='conversation-reasoning-effort-value']"
    Given I add mock OpenAI responses:
      | response         | stream |
      | RING_MODEL_REPLY | false  |
    When I type "Check my model selection" in "chat input" element with selector "[data-testid='agent-message-input']"
    And I press "Enter" key
    Then I should see "RING_MODEL_REPLY" text in "[data-testid='message-bubble']" or its frames
    And the last AI request should have parameters:
      | model | "test-speech-model" |

  @agent @mockOpenAI @modelParameters
  Scenario: Model parameters open for the current conversation
    When I click on a "settings button" element with selector "#open-preferences-button"
    And I switch to "preferences" window
    Given the test model has catalog metadata:
      """
      {"limit":{"output":8192}}
      """
    When I close "preferences" window
    And I switch to "main" window
    When I click on a "conversation actions" element with selector "[data-testid='agent-attach-button']"
    Then I should see a "prompt editing description" element with selector "[data-testid='prompt-edit-action']:has-text('预览请求，选择身份，编辑提示词和工具组')"
    And I should see a "goal description" element with selector "[data-testid='workflow-action-goal']:has-text('暂停')"
    And I capture the current window as "composer-action-descriptions.png"
    Then I should not see a "model parameter action" element with selector "[data-testid='conversation-model-parameters']"
    And I press "Escape" key
    When I click on a "settings button" element with selector "#open-preferences-button"
    And I switch to "preferences" window
    Given the test model has catalog metadata:
      """
      {"reasoning":true,"reasoningEfforts":["low","high"],"temperature":true,"limit":{"output":8192}}
      """
    When I close "preferences" window
    And I switch to "main" window
    When I click on a "conversation actions" element with selector "[data-testid='agent-attach-button']"
    And I click on a "current model parameters button" element with selector "[data-testid='conversation-model-parameters']"
    Then I should see a "current conversation model parameters dialog" element with selector "[data-testid='conversation-model-parameters-dialog'] [role='dialog']"
    And I should see a "current model name" element with selector "[data-testid='conversation-model-parameters-dialog'] h2:has-text('test-model')"
    When I click on a "reasoning selector" element with selector "[data-testid='conversation-model-parameters-dialog'] [role='combobox']"
    Then I should see "supported reasoning options" elements with selectors:
      | element description | selector |
      | default | [role='option']:text-is('模型默认值') |
      | low | [role='option']:text-is('低') |
      | high | [role='option']:text-is('高') |
    And I should not see an "unsupported fourth reasoning option" element with selector "[role='option'] >> nth=3"
    When I click on a "high reasoning effort" element with selector "[role='option']:text-is('高')"
    And I type "0.4" in "temperature" element with selector "[data-testid='conversation-model-parameters-dialog'] input[type='number'][max='2']"
    And I capture the current window as "model-parameters.png"
    And I click on a "save parameters" element with selector "[data-testid='conversation-model-parameters-dialog'] button:text-is('保存')"
    Then I should not see a "parameters dialog" element with selector "[data-testid='conversation-model-parameters-dialog']"
    When I click on a "conversation actions" element with selector "[data-testid='agent-attach-button']"
    And I click on a "reopen parameters" element with selector "[data-testid='conversation-model-parameters']"
    Then I should see a "saved reasoning effort" element with selector "[data-testid='conversation-model-parameters-dialog'] [role='combobox']:text-is('高')"
    And the "temperature" element with selector "[data-testid='conversation-model-parameters-dialog'] input[type='number'][max='2']" should have value "0.4"
    When I press "Escape" key
    Given I add mock OpenAI responses:
      | response | stream |
      | PARAMETER_ACCEPTANCE_COMPLETE | false |
    When I type "Verify selected parameters" in "chat input" element with selector "[data-testid='agent-message-input']"
    And I press "Enter" key
    Then the last AI request should have parameters:
      | reasoning_effort | "high" |
      | temperature | 0.4 |
      | top_p | 0.95 |
    Then I should see a "conversation message input" element with selector "[data-testid='agent-message-input']"

  @agent @mockOpenAI @modelParameters
  Scenario: A running chat uses the newly selected default model
    Given I add mock OpenAI responses:
      | response | stream |
      | FIRST_MODEL_REPLY | false |
      | SWITCHED_MODEL_REPLY | false |
    Then I should see a "selected model name" element with selector "[data-testid='model-selector-button'] input[value='test-model']"
    When I click on a "model picker" element with selector "[data-testid='model-selector-button'] input"
    Then I should see a "device owning the model" element with selector "[role='option']:has-text('test-model') .MuiTypography-caption:not(:empty)"
    And I capture the current window as "model-source.png"
    When I press "Escape" key
    When I click on a "current execution location" element with selector "[data-testid='conversation-execution-target-select'] input[value='此设备']"
    Then I should see a "local execution option" element with selector "[role='option']:has-text('在此桌面端运行')"
    And I capture the current window as "execution-location.png"
    When I press "Escape" key
    When I type "Verify the first route" in "chat input" element with selector "[data-testid='agent-message-input']"
    And I press "Enter" key
    Then I should see "FIRST_MODEL_REPLY" text in "[data-testid='message-bubble']" or its frames
    And the last AI request should have parameters:
      | model | "test-model" |
    When I click on a "settings button" element with selector "#open-preferences-button"
    And I switch to "preferences" window
    And I click on an "external services section" element with selector "[data-testid='preference-section-externalAPI']"
    And I click on an "add model button" element with selector "[data-testid='add-new-model-button']"
    And I type "test-model-alternate" in "provider model ID" element with selector "[data-testid='new-model-name-input']"
    And I type "Alternate test model" in "model display name" element with selector "[data-testid='new-model-display-name-input']"
    And I click on a "save model button" element with selector "[data-testid='save-new-model-button']"
    Then I should see an "added model" element with selector "[data-testid='model-chip-test-model-alternate']:has-text('Alternate test model')"
    When I click on a "default model picker" element with selector "[data-testid='default-model-selector'] button[title='打开']"
    And I click on an "alternate model" element with selector "[role='option']:has-text('Alternate test model')"
    Then I should see a "selected default model" element with selector "[data-testid='default-model-selector'] input[value='Alternate test model']"
    When I close "preferences" window
    And I switch to "main" window
    Then I should see a "new model name" element with selector "[data-testid='model-selector-button'] input[value='Alternate test model']"
    And I type "Verify the new route" in "chat input" element with selector "[data-testid='agent-message-input']"
    And I press "Enter" key
    Then I should see "SWITCHED_MODEL_REPLY" text in "[data-testid='message-bubble']" or its frames
    And the last AI request should have parameters:
      | model | "test-model-alternate" |

  @agent @mockOpenAI @conversationTitle
  Scenario: Generate a new title without editing the conversation
    Given I add mock OpenAI responses:
      | response | stream |
      | OPENING_TITLE_REPLY | false |
      | UPDATED_TOPIC_REPLY | false |
    When I type "Plan the weekly review" in "chat input" element with selector "[data-testid='agent-message-input']"
    And I press "Enter" key
    Then I should see "OPENING_TITLE_REPLY" text in "[data-testid='message-bubble']" or its frames
    When I click on a "generated opening title" element with selector "h6:text-is('Plan the weekly review')"
    And I clear text in "editable title" element with selector "input[aria-label='编辑对话标题']"
    And I type "Weekly review" in "editable title" element with selector "input[aria-label='编辑对话标题']"
    And I press "Enter" key
    When I type "Schedule the follow-up" in "chat input" element with selector "[data-testid='agent-message-input']"
    And I press "Enter" key
    Then I should see "UPDATED_TOPIC_REPLY" text in "[data-testid='message-bubble']" or its frames
    And I should see a "title saved by the user" element with selector "h6:text-is('Weekly review')"
    When I click on a "generate title" element with selector "button[aria-label='生成标题']"
    Then I should see a "title from the latest topic" element with selector "h6:text-is('Schedule the follow-up')"
    When I click on a "chat list" element with selector "[data-testid='tab-list-button']"
    Then I should see an "updated title in the chat list" element with selector "[data-testid='tab-list-dropdown'] [data-tab-type='chat']:has-text('Schedule the follow-up')"

  @agent @mockOpenAI @promptExperience
  Scenario: Prompt preview includes history tools and unsent input in both views
    Given I add mock OpenAI responses:
      | response                 | stream | embedding | toolName    | toolArguments                                    |
      |                          | false  |           | wiki-search | {"workspaceId":"{{wikiWorkspaceId}}","mode":"filter","filter":"[title[Index]]"} |
      | PROMPT_HISTORY_ASSISTANT  | false  |           |             |                                                  |
    When I type "PROMPT_HISTORY_USER" in "chat input" element with selector "[data-testid='agent-message-input']"
    And I press "Enter" key
    Then I should see "PROMPT_HISTORY_ASSISTANT" text in "[data-testid='message-bubble']" or its frames
    And I should not see a "pending run" element with selector "[data-testid='assistant-run-status']"
    When I type "UNSENT_PREVIEW_INPUT" in "chat input" element with selector "[data-testid='agent-message-input']"
    And I click on a "conversation actions" element with selector "[data-testid='agent-attach-button']"
    And I click on a "prompt preview" element with selector "[data-testid='prompt-edit-action']"
    And I switch to "promptPreview" window
    And I click on a "preview toggle" element with selector "[role='switch'][aria-label='显示预览']"
    And I click on an "editor toggle" element with selector "[role='switch'][aria-label='显示编辑']"
    Then I should see "prompt entries" elements with selectors:
      | element description | selector |
      | user history | [data-testid='prompt-preview-tree'] [data-prompt-entry-id]:has-text('PROMPT_HISTORY_USER') |
      | assistant history | [data-testid='prompt-preview-tree'] [data-prompt-entry-id]:has-text('PROMPT_HISTORY_ASSISTANT') |
      | tool | [data-testid='prompt-preview-tree'] [data-prompt-entry-id]:has-text('wiki-search') |
      | unsent input | [data-testid='prompt-preview-tree'] [data-prompt-entry-id]:has-text('UNSENT_PREVIEW_INPUT') |
    And I should not see an "untranslated tool description" element with selector "[data-testid='prompt-preview-tree'] [data-prompt-entry-id]:has-text('Schema.WikiSearch.')"
    When I remember the text and "data-prompt-entry-id" attribute of elements with selector "[data-testid='prompt-preview-tree'] [data-prompt-entry-id]" as "compiled prompt"
    And I capture the current window as "prompt-tree.png"
    And I hover on an "unsent prompt entry" element with selector "[data-testid='prompt-preview-tree'] [data-testid='prompt-preview-entry']:has-text('UNSENT_PREVIEW_INPUT')"
    And I capture the current window as "prompt-tree-history.png"
    And I click on a "flat message list tab" element with selector "[data-testid='prompt-execution-inspector'] [role='tab'] >> nth=1"
    Then the text and "data-prompt-entry-id" attribute of elements with selector "[data-testid='prompt-preview-flat'] [data-prompt-entry-id]" should match "compiled prompt"
    When I click on a "collapsed prompt source list" element with selector "[data-testid='prompt-preview-flat'] [data-testid='prompt-preview-sources'][aria-expanded='false'] >> nth=0"
    Then I should see an "editable source" element with selector "[data-testid='prompt-preview-flat'] li button[aria-label^='提示词编辑:']"
    And the text and "data-prompt-entry-id" attribute of elements with selector "[data-testid='prompt-preview-flat'] [data-prompt-entry-id]" should match "compiled prompt"
    When I click on an "expanded prompt source list" element with selector "[data-testid='prompt-preview-flat'] [data-testid='prompt-preview-sources'][aria-expanded='true']"
    And I capture the current window as "prompt-flat.png"
    When I click on a "history message detail" element with selector "[data-testid='prompt-execution-inspector'] [data-testid='prompt-preview-entry']:has-text('PROMPT_HISTORY_ASSISTANT')"
    Then I should see a "history source" element with selector "[data-testid='prompt-preview-audit-detail'] pre:has-text('PROMPT_HISTORY_ASSISTANT')"
    When I press "Escape" key
    Then I should not see a "message detail" element with selector "[data-testid='prompt-preview-audit-detail']"
    And I should see a "prompt inspector" element with selector "[data-testid='prompt-execution-inspector']"
    When I click on a "complete model request" element with selector "[data-testid='prompt-preview-model-request-detail']"
    Then the paginated JSON in "[data-testid='prompt-preview-audit-detail'] pre" with next button "[data-testid='prompt-preview-audit-detail-next']" should contain these texts and exclude "Schema.WikiSearch.":
      | UNSENT_PREVIEW_INPUT |
      | run-tool-script |
      | tools.tree() |
      | tools.tree(root) |
      | tools.search(query) |
      | tools.describe(name) |
      | tools.call(name, args) |
    And I capture the current window as "prompt-request.png"
    When I click on a "return from request detail" element with selector "[data-testid='prompt-preview-detail-back']"
    And I click on a "prompt tree tab" element with selector "[data-testid='prompt-execution-inspector'] [role='tab'] >> nth=0"
    Then the text and "data-prompt-entry-id" attribute of elements with selector "[data-testid='prompt-preview-tree'] [data-prompt-entry-id]" should match "compiled prompt"
    When I click on an "editor toggle" element with selector "[role='switch'][aria-label='显示编辑']"
    Then I should see a "form editor tab" element with selector "[role='tab']:has-text('表单编辑')"
    And I capture the current window as "prompt-form.png"
    When I click on a "prompt JSON tab" element with selector "[role='tab']:has-text('提示词 JSON')"
    Then I should see a "code editor" element with selector ".monaco-editor"
    And I capture the current window as "prompt-code.png"
    When I click on a "form editor tab" element with selector "[role='tab']:has-text('表单编辑')"
    And I click on a "last model request" element with selector "button[value='last-request']"
    Then I should see a "sent user message" element with selector "[data-testid='prompt-preview-tree'] [data-prompt-entry-id]:has-text('PROMPT_HISTORY_USER')"
    And I should not see an "unsent draft in the last request" element with selector "[data-prompt-entry-id]:has-text('UNSENT_PREVIEW_INPUT')"
    And I should not see a "reply generated after the request" element with selector "[data-prompt-entry-id]:has-text('PROMPT_HISTORY_ASSISTANT')"
    And I capture the current window as "prompt-last-request.png"
    When I click on a "next model request" element with selector "button[value='next']"
    Then I should see a "restored draft" element with selector "[data-prompt-entry-id]:has-text('UNSENT_PREVIEW_INPUT')"
    And I close "promptPreview" window
    And I switch to "main" window
    Then the "unsent chat input" element with selector "[data-testid='agent-message-input']" should have value "UNSENT_PREVIEW_INPUT"

  @agent @mockOpenAI
  Scenario: Wiki workspace discovery returns only IDs and titles
    Given I add mock OpenAI responses:
      | response               | stream | toolName             | toolArguments |
      |                        | false  | wiki-list-workspaces | {}            |
      | WORKSPACE_LIST_CHECKED | false  |                      |               |
    When I type "List my Wiki workspaces" in "chat input" element with selector "[data-testid='agent-message-input']"
    And I press "Enter" key
    Then I should see "WORKSPACE_LIST_CHECKED" text in "[data-testid='assistant-message']" or its frames
    And the mock provider should have received one paired "wiki-list-workspaces" result in exactly two requests
    And the last Wiki workspace list should contain only workspace IDs and titles

  @agent @mockOpenAI
  Scenario: Wiki-search tool usage
    # Add scenario-specific responses to the mock server
    Given I add mock OpenAI responses:
      | response                                                                                                                                                             | stream | embedding | toolName | toolArguments |
      |                                                                                                                                                                      | false  |           | wiki-search | {"workspaceId":"{{wikiWorkspaceId}}","mode":"filter","filter":"[title[Index]]"} |
      | 在 TiddlyWiki 中，Index 条目提供了编辑卡片的方法说明，点击右上角的编辑按钮可以开始对当前卡片进行编辑。此外，它还引导您访问中文教程页面和官方英文站点以获取更多信息。 | false  |           |          | |
    # Proceed with agent workflow in main window
    # Create another conversation directly from the tab bar.
    When I click on a "new tab button" element with selector "[data-tab-id='new-tab-button']"
    And I should see a "message input box" element with selector "[data-testid='agent-message-input']"
    # Step 4: Send message to agent - using generic steps combination
    When I click on a "message input textarea" element with selector "[data-testid='agent-message-input']"
    When I type "搜索 wiki 中的 index 条目并解释" in "chat input" element with selector "[data-testid='agent-message-input']"
    And I press "Enter" key
    Then I should see a "wiki search" element with selector "[data-testid='tool-disclosure']:has-text('wiki-search')"
    And the last Wiki filter result should include "Index"
    # Verify the last message contains the AI explanation about Index
    And I should see "Index" text in "[data-testid='assistant-message']:not([data-testid='work-disclosure'] *)" or its frames
    And I should see "编辑" text in "[data-testid='assistant-message']:not([data-testid='work-disclosure'] *)" or its frames

  @agent @mockOpenAI
  Scenario: Wiki operation
    # Add scenario-specific responses to the mock server
    Given I add mock OpenAI responses:
      | response                                                                                                                                                                                | stream | embedding | toolName | toolArguments |
      |                                                                                                                                                                                         | false  |           | wiki-put | {"workspaceId":"test-expected-to-fail","title":"testNote","text":"test"} |
      |                                                                                                                                                                                         | false  |           | wiki-put | {"workspaceId":"{{wikiWorkspaceId}}","title":"test","text":"这是测试内容"} |
      | 已成功在工作区 wiki 中创建条目 "test"。                                                                                                                                                 | false  |           |          | |
    # Step 1: Start a fresh tab and run the two-round wiki operation flow
    When I click on a "new tab button" element with selector "[data-tab-id='new-tab-button']"
    And I should see a "message input box" element with selector "[data-testid='agent-message-input']"
    # First round: try create note using test-expected-to-fail workspace (expected to fail)
    When I click on a "message input textarea" element with selector "[data-testid='agent-message-input']"
    When I type "在 wiki 里创建一个新笔记，内容为 test" in "chat input" element with selector "[data-testid='agent-message-input']"
    And I press "Enter" key
    Then I should see "已成功在工作区 wiki 中创建条目" text in "[data-testid='assistant-message']" or its frames
    And the last Wiki write should have saved "test"
    When I click on a "wiki operations" element with selector "summary:has-text('2 次工具调用')"
    And I click on a "failed operation" element with selector "[data-testid='tool-disclosure'] > summary >> nth=0"
    And I should see a "workspace error" element with selector "[data-testid='tool-disclosure'][open]:has-text('test-expected-to-fail'):has-text('Wiki workspace not found')"

  @agent @mockOpenAI @agentTabLanding
  Scenario: Returning from a wiki reuses the open conversation after its first message
    Given I add mock OpenAI responses:
      | response | stream |
      | RETURN_TO_THIS_CHAT | false |
    When I type "Keep this conversation open" in "chat input" element with selector "[data-testid='agent-message-input']"
    And I press "Enter" key
    Then I should see "RETURN_TO_THIS_CHAT" text in "[data-testid='assistant-message']" or its frames
    When I click on a "wiki workspace" element with selector "div[data-testid^='workspace-']:has-text('wiki')"
    Then I should see an "inactive agent" element with selector "[data-testid='workspace-agent'][data-active='false']"
    When I click on an "agent workspace" element with selector "[data-testid='workspace-agent']"
    Then I should see "RETURN_TO_THIS_CHAT" text in "[data-testid='assistant-message']" or its frames
    When I click on a "tab list" element with selector "[data-testid='tab-list-button']"
    Then I should see a "single open tab" element with selector "[data-testid^='tab-list-item-']:only-child"
    And I should see an "other devices view" element with selector "[data-testid='conversation-history-otherDevices'][aria-pressed='true']"
    When I click on an "all conversations view" element with selector "[data-testid='conversation-history-all']"
    Then I should see "RETURN_TO_THIS_CHAT" text in "[data-testid='conversation-history']" or its frames

  @agent @agentTabLanding
  Scenario: Closing the last tab opens a fresh conversation
    Given I click on a "tab list button" element with selector "[data-testid='tab-list-button']"
    And I should see a "tab list dropdown" element with selector "[data-testid='tab-list-dropdown']"
    When I click all "tab close button" elements matching selector "[data-testid^='tab-close-']"
    Then I should see a "message input box" element with selector "[data-testid='agent-message-input']"

  @agent @mockOpenAI
  Scenario: Streamed assistant response can be cancelled mid-stream and send button returns
    # Add scenario-specific responses to the mock server
    Given I add mock OpenAI responses:
      | response                                                                                               | stream |
      | partial_chunk_1<stream_split>partial_chunk_2<stream_split>partial_chunk_3<stream_split>partial_chunk_4 | true   |
    When I click on a "new conversation" element with selector "[data-tab-id='new-tab-button']"
    And I should see a "message input box" element with selector "[data-testid='agent-message-input']"
    When I click on a "message input textarea" element with selector "[data-testid='agent-message-input']"
    When I type "Start long streaming" in "chat input" element with selector "[data-testid='agent-message-input']"
    And I press "Enter" key
    # Wait for streaming container to appear and contain the first chunk
    Then I should see "partial_chunk_1" text in "[data-testid='assistant-streaming-text']" or its frames
    And I should see a "cancel icon" element with selector "[data-testid='cancel-icon']"
    # Click cancel button mid-stream
    When I click on a "cancel button" element with selector "[data-testid='agent-send-button']"
    Then I should see a "continue action" element with selector "button[data-testid='agent-send-button'][aria-label='继续生成']:enabled"
    And the "accepted draft" element with selector "[data-testid='agent-message-input']" should have value ""
    And I should no longer see "partial_chunk_4" text in "[data-testid='assistant-message']" or its frames
    When I type "Next draft" in "chat input" element with selector "[data-testid='agent-message-input']"
    Then I should see a "send action" element with selector "button[data-testid='agent-send-button']:enabled [data-testid='send-icon']"
