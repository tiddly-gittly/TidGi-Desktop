Feature: Agent Prompt Editing and Tool Toggle
  As a user
  I want to edit agent prompts and toggle tools on/off
  So that I can customize agent behavior without creating a new agent

  Background:
    Given I add test ai settings
    And I have started the mock OpenAI server without rules
    Then I launch the TidGi application
    And I wait for the page to load completely
    And I should see a "page body" element with selector "body"
    # Navigate to agent workspace
    And I click on an "agent workspace button" element with selector "[data-testid='workspace-agent']"
    And I should see a "new tab button" element with selector "[data-tab-id='new-tab-button']"

  @promptEdit @mockOpenAI
  Scenario: Edit prompt text and verify it reaches AI server
    # Add mock response
    Given I add mock OpenAI responses:
      | response                               | stream |
      | 我是自定义提示词配置的助手，你好！     | false  |
    # Open edit agent definition page via right-click context menu on default agent
    When I click on a "tab list" element with selector "[data-testid='tab-list-button']"
    And I right-click on an "active chat tab" element with selector "[data-testid^='tab-list-item-'][data-tab-type='chat']:first-of-type"
    When I click on a "edit definition menu item" element with selector "[data-testid='edit-definition-menu-item']"
    # Verify edit interface loaded
    And I should see a "prompt config form" element with selector "[data-testid='edit-agent-prompt-form']"
    And I should see a "config tabs" element with selector "[data-testid='edit-agent-prompt-form'] .MuiTabs-root"
    # Click first tab (prompts), expand first array item, and edit the system prompt text
    When I click on "first config tab and expand array item button and system prompt text field" elements with selectors:
      | element description        | selector                                                                                                                                                                                                      |
      | first config tab           | [data-testid='edit-agent-prompt-form'] .MuiTab-root:first-of-type                                                                                                                                             |
      | expand array item button   | [data-testid='edit-agent-prompt-form'] [role='tabpanel']:not([hidden]) [data-testid='prompt-array-item-toggle-0'] |
      | system prompt text field   | [data-testid='edit-agent-prompt-form'] [role='tabpanel']:not([hidden]) textarea[id='root/prompts/0/text']:not([readonly])                                                                                                  |
    When I clear text in "system prompt text field" element with selector "[data-testid='edit-agent-prompt-form'] [role='tabpanel']:not([hidden]) textarea[id='root/prompts/0/text']:not([readonly])"
    When I type "你是一个专门负责回答关于TidGi桌面应用问题的助手。" in "system prompt text field" element with selector "[data-testid='edit-agent-prompt-form'] [role='tabpanel']:not([hidden]) textarea[id='root/prompts/0/text']:not([readonly])"
    # Test in the embedded chat: send a message and verify modified prompt is used
    When I click on a "message input textarea" element with selector "[data-testid='agent-message-input']"
    When I type "你好" in "chat input" element with selector "[data-testid='agent-message-input']"
    And I press "Enter" key
    Then I should see 2 messages in chat history
    # Verify the edited prompt reached the server
    And the last AI request should contain system prompt "你是一个专门负责回答关于TidGi桌面应用问题的助手。"

  @toolToggle @mockOpenAI
  Scenario: Disabling Wiki search removes it from script discovery and execution without rewriting the system prompt
    Given I add mock OpenAI responses:
      | response | stream | toolName | toolArguments |
      | | false | run-tool-script | {"source":"export default async ({tools}) => (await tools.search('tiddler-search')).items.some(t => t.name === 'tiddler-search') && (await tools.describe('tiddler-search')).parameters ? 'SEARCH_AVAILABLE' : 'SEARCH_MISSING'"} |
      | 第一次回复（工具启用时） | false | | |
      | | false | run-tool-script | {"source":"export default async ({tools}) => { if ((await tools.search('tiddler-search')).items.some(t => t.name === 'tiddler-search')) return 'STILL_LISTED'; try { await tools.call('tiddler-search', {workspaceId:{{wikiWorkspaceId}}, mode:'filter', filter:'[title[Index]]'}); return 'STILL_CALLABLE'; } catch { return 'SEARCH_BLOCKED'; } }"} |
      | 第二次回复（工具禁用后） | false | | |
    # Open edit agent definition page
    When I click on a "tab list" element with selector "[data-testid='tab-list-button']"
    And I right-click on an "active chat tab" element with selector "[data-testid^='tab-list-item-'][data-tab-type='chat']:first-of-type"
    When I click on a "edit definition menu item" element with selector "[data-testid='edit-definition-menu-item']"
    And I should see a "prompt config form" element with selector "[data-testid='edit-agent-prompt-form']"
    # First send a message with all tools enabled to establish baseline
    When I click on a "message input textarea" element with selector "[data-testid='agent-message-input']"
    When I type "测试工具启用" in "chat input" element with selector "[data-testid='agent-message-input']"
    And I press "Enter" key
    Then I should see "第一次回复（工具启用时）" text in "[data-testid='assistant-message']" or its frames
    And the last AI request tool message should contain "SEARCH_AVAILABLE"
    And the last AI request system prompt should not contain "tiddler-search"
    When I click on a "Wiki search tool group" element with selector "[data-testid='edit-agent-prompt-form'] input[value='wikiSearch']:checked"
    # Wait for the preview agent to be recreated (form change triggers recreation with 500ms debounce)
    And I wait for 1.5 seconds for "preview agent recreation after form change"
    Then I should see a "disabled Wiki search group" element with selector "[data-testid='edit-agent-prompt-form'] input[value='wikiSearch']:not(:checked)"
    When I click on a "message input textarea" element with selector "[data-testid='agent-message-input']"
    When I type "测试工具禁用" in "chat input" element with selector "[data-testid='agent-message-input']"
    And I press "Enter" key
    Then I should see "第二次回复（工具禁用后）" text in "[data-testid='assistant-message']" or its frames
    And the last AI request tool message should contain "SEARCH_BLOCKED"
    And the last AI request system prompt should not contain "tiddler-search"
