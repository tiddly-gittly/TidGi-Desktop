@desktopNewCapabilities @mockOpenAI
Feature: Desktop persistent conversations and portable tool capabilities
  Background:
    Given I add test ai settings
    And I have started the mock OpenAI server without rules
    Then I launch the TidGi application
    And I wait for the page to load completely
    Given isolated Desktop capability conversations exist
    And I click on a "agent workspace" element with selector "[data-testid='workspace-agent']"
    Then I should see a "pinned source conversation" element with selector "text='Capability Source'"
    Then I should see a "message input" element with selector "[data-testid='agent-message-input']"

  @backgroundTasks
  Scenario: A script reads a completed terminal task and cancels only the other task
    Given I add mock OpenAI responses:
      | response | stream | toolName | toolScriptFile |
      | | false | run-tool-script | backgroundTerminal.mjs |
      | BACKGROUND_CHECK_FINISHED | false | | |
    When I type "BACKGROUND_TERMINAL_CHECK" in "chat input" element with selector "[data-testid='agent-message-input']"
    And I press "Enter" key
    Then the background terminal script should return to the mock provider
    And I should see "BACKGROUND_CHECK_FINISHED" text in "[data-testid='message-bubble']" or its frames
    And I should not see a "running assistant" element with selector "[data-testid='assistant-run-status']"
    When I click on a "background tasks" element with selector "button:has(:text-matches('后台任务|背景工作|Background tasks'))"
    Then I should see a "short command" element with selector "[role='dialog'] [role='button']:has-text('E2E finish')"
    And the mock provider should have received one paired "run-tool-script" result in exactly two requests
    And the last AI request tool message should contain "TIDGI_42; exit=0; finished=1; cancelled=1"
    And I should see a "successful command" element with selector "[role='dialog'] [role='button']:has-text('E2E finish'):has(:text-matches('成功|Succeeded'))"
    And I should see a "cancelled command" element with selector "[role='dialog'] [role='button']:has-text('E2E cancel'):has(:text-matches('已取消|Cancelled'))"
    And I wait for 0.5 seconds for "the task dialog to finish fading in before the screenshot"
    And I capture the current window as "desktop-background-terminals.png"

  Scenario: A packaged tool script calls a real wiki tool and avatar generation stays a draft
    Given I add mock OpenAI responses:
      | response | stream | toolName | toolArguments |
      | | false | run-tool-script | {"source":"export default async ({tools}) => { const workspaceId = {{wikiWorkspaceId}}; const raw = await tools.call('tiddler-search', {workspaceId, mode:'filter', filter:'[title[Index]]'}); const result = typeof raw === 'string' ? JSON.parse(raw) : raw; if (result.workspaceId !== workspaceId) throw new Error('Unexpected Wiki'); return 'SCRIPT_EXECUTED_IN_PACKAGED_APP: ' + result.tiddlers[0].title; }"} |
      | SCRIPT_FINAL_ANSWER | false | | |
    When I type "CAPABILITY_SCRIPT_REQUEST" in "chat input" element with selector "[data-testid='agent-message-input']"
    And I press "Enter" key
    Then I should see "SCRIPT_FINAL_ANSWER" text in "[data-testid='message-bubble']" or its frames
    And the last AI request tool message should contain "SCRIPT_EXECUTED_IN_PACKAGED_APP: Index"
    And the last AI request should not contain "Click {{$:/core/images/edit-button}}"
    And I should not see a "running assistant" element with selector "[data-testid='assistant-run-status']"
    When I right-click on a "assistant avatar menu" element with selector "[data-testid='message-participant']:has-text('Capability Source')"
    And I click on a "generate avatar action" element with selector "[role='menuitem']:has-text('生成头像')"
    Then the "avatar prompt" element with selector "[data-testid='agent-message-input']" should have value "请使用 image-generate 为当前会话“Capability Source”生成一个有辨识度的头像，然后使用 conversation-set-avatar 将生成的图片设置为当前会话头像。"
    And I should not see a "running assistant" element with selector "[data-testid='assistant-run-status']"
    And the last AI request user message should not contain "请使用 image-generate"
    And I capture the current window as "desktop-script-avatar-draft.png"
    When I close the TidGi application
    And I launch the TidGi application
    And I wait for the page to load completely
    And I click on a "agent workspace" element with selector "[data-testid='workspace-agent']"
    Then I should see a "restored pinned source" element with selector "text='Capability Source'"
    Then I should see "SCRIPT_FINAL_ANSWER" text in "[data-testid='message-bubble']" or its frames
    When I click on a "persisted script tool" element with selector "[data-testid='tool-disclosure'] > summary"
    Then I should see "tiddler-search" text in "[data-testid='tool-disclosure'] [data-testid='tool-disclosure'] > summary" or its frames
    When I click on a "persisted wiki tool" element with selector "[data-testid='tool-disclosure'] [data-testid='tool-disclosure'] > summary"
    Then I should see "Index" text in "[data-testid='tool-disclosure'] [data-testid='tool-disclosure'] [data-testid='tool-history-controls'] > div:last-child:has-text('tiddlers'):has-text('title')" or its frames
    And I capture the current window as "desktop-script-after-restart.png"

  Scenario: Mentioning two conversations routes the message and wakes both recipients
    Given I add mock OpenAI responses:
      | response | stream |
      | RECIPIENT_WAKE_ANSWER | true |
      | RECIPIENT_WAKE_ANSWER | true |
      | RECIPIENT_WAKE_ANSWER | true |
    When I type "@Capability Recipient Alpha" in "chat input" element with selector "[data-testid='agent-message-input']"
    And I click on a "first recipient" element with selector "[role='option']:has-text('Capability Recipient Alpha')"
    And I type "@Capability Recipient Beta" in "chat input" element with selector "[data-testid='agent-message-input']"
    And I click on a "second recipient" element with selector "[role='option']:has-text('Capability Recipient Beta')"
    Then I should see "@Capability Recipient Alpha" text in ".MuiChip-root" or its frames
    And I should see "@Capability Recipient Beta" text in ".MuiChip-root" or its frames
    When I type "MENTION_ROUTING_PAYLOAD" in "chat input" element with selector "[data-testid='agent-message-input']"
    And I press "Enter" key
    And I click on a "tab menu" element with selector "[data-testid='tab-list-button']"
    And I click on a "first recipient tab" element with selector "[data-tab-id='e2e-capability-alpha']"
    Then I should see "RECIPIENT_WAKE_ANSWER" text in "[data-testid='message-bubble']" or its frames
    And I should see "MENTION_ROUTING_PAYLOAD" text in "[data-testid='message-bubble']" or its frames
    And there should be between 2 and 2 elements matching "[data-testid='message-bubble'][data-memeloop-message-id]" with distinct "data-memeloop-message-id" attributes
    And I wait for 0.5 seconds for "wiki iframe text to paint before capturing the visible conversation"
    And I capture the current window as "desktop-mention-recipient-alpha.png"
    When I click on a "tab menu" element with selector "[data-testid='tab-list-button']"
    And I click on a "second recipient tab" element with selector "[data-tab-id='e2e-capability-beta']"
    Then I should see "RECIPIENT_WAKE_ANSWER" text in "[data-testid='message-bubble']" or its frames
    And I should see "MENTION_ROUTING_PAYLOAD" text in "[data-testid='message-bubble']" or its frames
    And there should be between 2 and 2 elements matching "[data-testid='message-bubble'][data-memeloop-message-id]" with distinct "data-memeloop-message-id" attributes
    And I wait for 0.5 seconds for "wiki iframe text to paint before capturing the visible conversation"
    And I capture the current window as "desktop-mention-recipient-beta.png"

  Scenario: Clicking a completed child conversation name locates its real answer
    Given I add mock OpenAI responses:
      | response | stream | toolName | toolArguments |
      | | false | agent-delegate | {"prompt":"Child answer anchor task","profileId":"e2e-desktop-capabilities","background":false} |
      | CHILD_ANCHOR_ANSWER | false | | |
      | CHILD_ANCHOR_ANSWER | false | | |
      | CHILD_ANCHOR_ANSWER | false | | |
      | CHILD_ANCHOR_ANSWER | false | | |
    When I type "CAPABILITY_CHILD_REQUEST" in "chat input" element with selector "[data-testid='agent-message-input']"
    And I press "Enter" key
    Then I should see "CHILD_ANCHOR_ANSWER" text in "[data-testid='message-bubble']" or its frames
    And I should not see a "running assistant" element with selector "[data-testid='assistant-run-status']"
    When I click on a "spawn tool" element with selector "[data-testid='tool-disclosure'] > summary"
    Then I should see a "child conversation identity" element with selector "[data-testid='tool-disclosure'] [data-testid='message-participant']"
    And I should see "Child answer anchor task" text in "[data-testid='tool-disclosure']" or its frames
    And I should not see a "raw conversation reference" element with selector "[data-testid='tool-call-result']:has-text('conversationRef')"
    And I capture the current window as "desktop-child-tool-card.png"
    When I click on a "child conversation name" element with selector "[data-testid='tool-disclosure'] button:has-text('Child answer anchor task')"
    Then I should see a "focused child answer" element with selector "[data-memeloop-message-id]:focus:has([data-testid='assistant-message'])"
    And I should see "CHILD_ANCHOR_ANSWER" text in "[data-memeloop-message-id]:focus" or its frames
    And I capture the current window as "desktop-child-message-anchor.png"

  @conversationBindings
  Scenario: Chat entry bindings and device defaults survive reopening and restart
    And I click on a "chat plus menu" element with selector "[data-testid='agent-attach-button']"
    And I click on a "bind conversation entry" element with selector "[role='option']:has-text('为对话绑定入口')"
    Then I should see "为对话绑定入口" text in "[role='dialog']" or its frames
    When I click on a "device default action" element with selector "[role='dialog'] button:has-text('设为当前设备默认')"
    And I type "Index" in "note search" element with selector "[role='dialog'] .MuiTextField-root:has(label:text-is('搜索条目')) input"
    And I click on a "bind Index note" element with selector "[role='dialog'] button[aria-label='添加 Index']"
    Then I should see a "source note binding" element with selector "[role='dialog'] button[aria-label='解除 Index']"
    When I click on a "close binding dialog" element with selector "[role='dialog'] button:text-is('完成')"
    And I click on a "tab menu" element with selector "[data-testid='tab-list-button']"
    And I click on a "second conversation" element with selector "[data-tab-id='e2e-capability-alpha']"
    And I click on a "chat plus menu" element with selector "[data-testid='agent-attach-button']"
    And I click on a "bind conversation entry" element with selector "[role='option']:has-text('为对话绑定入口')"
    When I click on a "device default action" element with selector "[role='dialog'] button:has-text('设为当前设备默认')"
    And I type "Index" in "note search" element with selector "[role='dialog'] .MuiTextField-root:has(label:text-is('搜索条目')) input"
    And I click on a "bind Index note" element with selector "[role='dialog'] button[aria-label='添加 Index']"
    And I click on a "note default action" element with selector "[role='dialog'] button:text-is('设为条目默认')"
    Then I should see "当前设备默认对话" text in "[role='dialog'] .MuiChip-root" or its frames
    And I should see "条目默认对话" text in "[role='dialog'] .MuiChip-root" or its frames
    And I should see a "linked Index note" element with selector "[role='dialog'] button[aria-label='解除 Index']"
    And I capture the current window as "desktop-conversation-bindings-default.png"
    When I click on a "close binding dialog" element with selector "[role='dialog'] button:text-is('完成')"
    And I click on a "chat plus menu" element with selector "[data-testid='agent-attach-button']"
    And I click on a "bind conversation entry" element with selector "[role='option']:has-text('为对话绑定入口')"
    Then I should see "当前设备默认对话" text in "[role='dialog'] .MuiChip-root" or its frames
    And I should see "条目默认对话" text in "[role='dialog'] .MuiChip-root" or its frames
    And I should see a "linked Index note" element with selector "[role='dialog'] button[aria-label='解除 Index']"
    And I capture the current window as "desktop-conversation-bindings-reopened.png"
    When I click on a "close binding dialog" element with selector "[role='dialog'] button:text-is('完成')"
    And I close the TidGi application
    And I launch the TidGi application
    And I wait for the page to load completely
    And I click on a "agent workspace" element with selector "[data-testid='workspace-agent']"
    Then I should see a "pinned tab before the device default" element with selector "text='Capability Source'"
    When I click on a "tab menu" element with selector "[data-testid='tab-list-button']"
    And I click on a "saved device default" element with selector "[data-tab-id='e2e-capability-alpha']"
    Then I should see a "device default conversation" element with selector "text='Capability Recipient Alpha'"
    And I click on a "chat plus menu" element with selector "[data-testid='agent-attach-button']"
    And I click on a "bind conversation entry" element with selector "[role='option']:has-text('为对话绑定入口')"
    Then I should see "当前设备默认对话" text in "[role='dialog'] .MuiChip-root" or its frames
    And I should see "条目默认对话" text in "[role='dialog'] .MuiChip-root" or its frames
    And I should see a "linked Index note" element with selector "[role='dialog'] button[aria-label='解除 Index']"
    And I capture the current window as "desktop-conversation-bindings-after-restart.png"
