@agent @mockOpenAI @tool-turn-acceptance
Feature: Packaged long tool turns and empty-input continuation
  Background:
    Given I add test ai settings
    And I have started the mock OpenAI server without rules
    When I launch the TidGi application
    And I wait for the page to load completely
    And I click on an "agent workspace" element with selector "[data-testid='workspace-agent']"
    Then I should see a "message input" element with selector "[data-testid='agent-message-input']"

  Scenario: Twenty four tools expand and collapse while the turn preview shows the conclusion
    Given the active packaged conversation contains 24 "batch" tools and "with" conclusion
    Then I should see "E2E_POST_TOOL_CONCLUSION" text in "[data-testid='assistant-message']" or its frames
    And I should see a "collapsed work group" element with selector "[data-testid='work-disclosure']:not([open])"
    When I click on a "work group" element with selector "[data-testid='work-disclosure'] > summary"
    Then I should see a "expanded work group" element with selector "[data-testid='work-disclosure'][open]"
    And there should be between 24 and 24 elements matching "[data-testid='tool-disclosure']" with distinct "data-memeloop-history-anchor" attributes
    And I should see "剪藏工具长轮次验收会话" text in "body" or its frames
    And I should see "验收" text in "[data-testid='message-participant']" or its frames
    And I should not see a "full title under avatar" element with selector "[data-testid='message-participant']:has-text('剪藏工具长轮次验收会话')"
    And I capture the current window as "tool-turn-24-expanded-short-name.png"
    When I click on a "work group" element with selector "[data-testid='work-disclosure'] > summary"
    Then I should see a "collapsed work group" element with selector "[data-testid='work-disclosure']:not([open])"
    And I should not see a "mounted tool card" element with selector "[data-testid='tool-disclosure']"
    When I hover on a "turn timeline marker" element with selector "[data-timeline-entry-index='0']"
    Then I should see a "post-tool conclusion preview" element with selector "[role='tooltip']:has-text('E2E_POST_TOOL_CONCLUSION')"
    And I should not see a "pre-tool plan used as conclusion" element with selector "[role='tooltip']:has-text('E2E_PRE_TOOL_PLAN')"
    And I capture the current window as "tool-turn-conclusion-preview.png"

  Scenario: Scrolling a long tool-only turn automatically loads older tool history
    Given the active packaged conversation contains 33 "sequential" tools and "without" conclusion
    Then I should see a "tool-only group" element with selector "[data-testid='tool-group-disclosure'] > summary"
    And I capture the current window as "tool-only-stage-collapsed.png"
    When I click on a "tool-only group" element with selector "[data-testid='tool-group-disclosure'] > summary"
    Then I should see a "tool card" element with selector "[data-testid='tool-disclosure']"
    When I remember the text and "data-memeloop-history-anchor" attribute of elements with selector "[data-testid='tool-disclosure'] >> nth=0" as "resident tool boundary"
    And I scroll a "conversation viewport" element with selector "[data-testid='conversation-viewport']" to the top
    Then the text and "data-memeloop-history-anchor" attribute of elements with selector "[data-testid='tool-disclosure'] >> nth=0" should not match "resident tool boundary"
    And I capture the current window as "tool-only-auto-loaded-history.png"
    When I remember the text and "data-memeloop-history-anchor" attribute of elements with selector "[data-testid='tool-disclosure'] >> nth=-1" as "newer page boundary"
    And I focus on a "last tool summary" element with selector "[data-testid='tool-disclosure'] > summary >> nth=-1"
    And I press "End" key
    Then the text and "data-memeloop-history-anchor" attribute of elements with selector "[data-testid='tool-disclosure'] >> nth=-1" should not match "newer page boundary"
    Then I capture the current window as "tool-only-auto-loaded-newer.png"

  Scenario: Clicking continue with empty input persists no synthetic user message
    Given I add mock OpenAI responses:
      | response | stream |
      | E2E_INITIAL_FINISHED_ANSWER | true |
      | E2E_CONTINUED_WITH_EMPTY_INPUT | true |
    When I type "E2E_REAL_USER_REQUEST" in "chat input" element with selector "[data-testid='agent-message-input']"
    And I press "Enter" key
    Then I should see "E2E_INITIAL_FINISHED_ANSWER" text in "[data-testid='assistant-message']" or its frames
    And I should not see a "running assistant" element with selector "[data-testid='assistant-run-status']"
    And the isolated conversation should retain only the user message "E2E_REAL_USER_REQUEST"
    And the "empty composer" element with selector "[data-testid='agent-message-input']" should have value ""
    When I click on a "continue generating" element with selector "[data-testid='agent-send-button']:not([disabled])"
    Then I should see "E2E_CONTINUED_WITH_EMPTY_INPUT" text in "[data-testid='assistant-message']" or its frames
    And I should not see a "running assistant" element with selector "[data-testid='assistant-run-status']"
    And the isolated conversation should retain only the user message "E2E_REAL_USER_REQUEST"
    And I capture the current window as "tool-turn-empty-input-continued.png"

  Scenario: Empty input continues the original turn while browsing an older page
    Given the active packaged conversation contains 33 "sequential" tools and "with" conclusion
    And I add mock OpenAI responses:
      | response | stream |
      | E2E_CONTINUED_FROM_OLDER_PAGE | true |
    Then I should see "E2E_POST_TOOL_CONCLUSION" text in "[data-testid='assistant-message']" or its frames
    When I click on a "tool-only group" element with selector "[data-testid='tool-group-disclosure'] > summary"
    And I remember the text and "data-memeloop-history-anchor" attribute of elements with selector "[data-testid='tool-disclosure'] >> nth=0" as "earlier page boundary"
    And I scroll a "conversation viewport" element with selector "[data-testid='conversation-viewport']" to the top
    Then the text and "data-memeloop-history-anchor" attribute of elements with selector "[data-testid='tool-disclosure'] >> nth=0" should not match "earlier page boundary"
    Then I should not see a "live tail answer" element with selector "[data-testid='assistant-message']:has-text('E2E_POST_TOOL_CONCLUSION')"
    And the "empty composer" element with selector "[data-testid='agent-message-input']" should have value ""
    And I should see a "continue icon on older page" element with selector "[data-testid='agent-send-button'][aria-label='继续生成']:enabled svg"
    And I should not see a "new message floating hint on ordinary history" element with selector "[data-testid='pending-new-messages']"
    And I capture the current window as "older-page-continue-enabled.png"
    When I click on a "continue generating" element with selector "[data-testid='agent-send-button']:not([disabled])"
    Then I should see "E2E_CONTINUED_FROM_OLDER_PAGE" text in "[data-testid='assistant-message']" or its frames
    And I should not see a "running assistant" element with selector "[data-testid='assistant-run-status']"
    And the isolated conversation should retain only the user message "E2E_TOOL_TURN_QUESTION"
    And I capture the current window as "older-page-continued-same-turn.png"

  Scenario: More than thirty two tool batches finish normally with the test provider
    Given I add mock OpenAI responses:
      | response | stream | toolName | toolArguments |
      | | false | run-tool-script | {"source":"export default async () => 'E2E_BATCH_1';"} |
      | | false | run-tool-script | {"source":"export default async () => 'E2E_BATCH_2';"} |
      | | false | run-tool-script | {"source":"export default async () => 'E2E_BATCH_3';"} |
      | | false | run-tool-script | {"source":"export default async () => 'E2E_BATCH_4';"} |
      | | false | run-tool-script | {"source":"export default async () => 'E2E_BATCH_5';"} |
      | | false | run-tool-script | {"source":"export default async () => 'E2E_BATCH_6';"} |
      | | false | run-tool-script | {"source":"export default async () => 'E2E_BATCH_7';"} |
      | | false | run-tool-script | {"source":"export default async () => 'E2E_BATCH_8';"} |
      | | false | run-tool-script | {"source":"export default async () => 'E2E_BATCH_9';"} |
      | | false | run-tool-script | {"source":"export default async () => 'E2E_BATCH_10';"} |
      | | false | run-tool-script | {"source":"export default async () => 'E2E_BATCH_11';"} |
      | | false | run-tool-script | {"source":"export default async () => 'E2E_BATCH_12';"} |
      | | false | run-tool-script | {"source":"export default async () => 'E2E_BATCH_13';"} |
      | | false | run-tool-script | {"source":"export default async () => 'E2E_BATCH_14';"} |
      | | false | run-tool-script | {"source":"export default async () => 'E2E_BATCH_15';"} |
      | | false | run-tool-script | {"source":"export default async () => 'E2E_BATCH_16';"} |
      | | false | run-tool-script | {"source":"export default async () => 'E2E_BATCH_17';"} |
      | | false | run-tool-script | {"source":"export default async () => 'E2E_BATCH_18';"} |
      | | false | run-tool-script | {"source":"export default async () => 'E2E_BATCH_19';"} |
      | | false | run-tool-script | {"source":"export default async () => 'E2E_BATCH_20';"} |
      | | false | run-tool-script | {"source":"export default async () => 'E2E_BATCH_21';"} |
      | | false | run-tool-script | {"source":"export default async () => 'E2E_BATCH_22';"} |
      | | false | run-tool-script | {"source":"export default async () => 'E2E_BATCH_23';"} |
      | | false | run-tool-script | {"source":"export default async () => 'E2E_BATCH_24';"} |
      | | false | run-tool-script | {"source":"export default async () => 'E2E_BATCH_25';"} |
      | | false | run-tool-script | {"source":"export default async () => 'E2E_BATCH_26';"} |
      | | false | run-tool-script | {"source":"export default async () => 'E2E_BATCH_27';"} |
      | | false | run-tool-script | {"source":"export default async () => 'E2E_BATCH_28';"} |
      | | false | run-tool-script | {"source":"export default async () => 'E2E_BATCH_29';"} |
      | | false | run-tool-script | {"source":"export default async () => 'E2E_BATCH_30';"} |
      | | false | run-tool-script | {"source":"export default async () => 'E2E_BATCH_31';"} |
      | | false | run-tool-script | {"source":"export default async () => 'E2E_BATCH_32';"} |
      | | false | run-tool-script | {"source":"export default async () => 'E2E_BATCH_33';"} |
      | | false | run-tool-script | {"source":"export default async () => 'E2E_BATCH_34';"} |
      | E2E_FINISHED_AFTER_34_BATCHES | true | | |
    When I type "E2E_RUN_34_TOOL_BATCHES" in "chat input" element with selector "[data-testid='agent-message-input']"
    And I press "Enter" key
    Then I should see "E2E_FINISHED_AFTER_34_BATCHES" text in "[data-testid='assistant-message']" or its frames
    And I should not see a "running assistant" element with selector "[data-testid='assistant-run-status']"
    And the last AI request tool message should contain "E2E_BATCH_34"
    And the isolated conversation should retain only the user message "E2E_RUN_34_TOOL_BATCHES"
    And I capture the current window as "finished-after-34-tool-batches.png"
