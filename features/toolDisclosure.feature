Feature: Tool work disclosure
  Background:
    Given I add test ai settings
    And I have started the mock OpenAI server without rules
    Then I launch the TidGi application
    And I wait for the page to load completely
    And I click on "agent workspace button and new tab button" elements with selectors:
      | element description | selector                        |
      | agent workspace     | [data-testid='workspace-agent'] |
      | new tab button      | [data-tab-id='new-tab-button']  |
    Then I should see a "message input box" element with selector "[data-testid='agent-message-input']"

  @toolDisclosure @mockOpenAI
  Scenario Outline: Tool calls keep their inputs, results and failures together
    When I use the "<theme>" application theme
    Given I add mock OpenAI responses:
      | response | stream | toolName | toolArguments | delayMs |
      | PROCESS_GOAL: I will inspect two wiki entries. | false | tiddler-search | {"workspaceId":"{{wikiWorkspaceId}}","mode":"filter","filter":"[title[Index]]"} | |
      | | false | tiddler-search | {"workspaceId":"Missing workspace","mode":"filter","filter":"[title[GettingStarted]]"} | |
      | FINAL_TOOL_SUMMARY: Both searches are complete. This conclusion stays visible. | false | | | 6000 |
    When I type "TOOL_DISCLOSURE_TEST search the wiki twice" in "chat input" element with selector "[data-testid='agent-message-input']"
    And I press "Enter" key
    Then I should see a "collapsed live tool group" element with selector "[data-testid='tool-group-disclosure']:not([open])"
    And I should not see a "completed work wrapper" element with selector "[data-testid='work-disclosure']"
    And I should see a "running assistant" element with selector "[data-testid='assistant-run-status']"
    And I should see "PROCESS_GOAL" text in "[data-testid='message-bubble']" or its frames
    And I capture the current window as "tools-<theme>-live.png"
    And I should not see a "running assistant" element with selector "[data-testid='assistant-run-status']"
    And I should see a "collapsed completed work" element with selector "[data-testid='work-disclosure']:not([open]) > summary:has-text('3')"
    And I capture the current window as "tools-<theme>-completed.png"
    When I click on a "completed work summary" element with selector "[data-testid='work-disclosure'] > summary"
    Then I should see a "second search card" element with selector "[data-testid='tool-disclosure'] >> nth=1"
    And I should see "PROCESS_GOAL" text in "[data-testid='work-disclosure']" or its frames
    And I should not see a "repeated tool group" element with selector "[data-testid='work-disclosure'] [data-testid='tool-group-disclosure']"
    And I should not see a "third tool card" element with selector "[data-testid='tool-disclosure'] >> nth=2"
    When I click on a "failed search" element with selector "[data-testid='tool-disclosure'] > summary >> nth=1"
    Then I should see a "formatted failed search input" element with selector "[data-testid='tool-disclosure'][open] [data-testid='tool-history-controls'] > div:first-child:has-text('Missing workspace'):has-text('[title[GettingStarted]]')"
    And I should see a "failure in its search card" element with selector "[data-testid='tool-disclosure'][open] [data-testid='tool-history-controls'] > div:last-child:has-text('Wiki workspace not found')"
    And I should not see a "failure as a chat reply" element with selector "[data-testid='assistant-message']:has-text('Wiki workspace not found')"
    When I click on a "failed search" element with selector "[data-testid='tool-disclosure'] > summary >> nth=1"
    And I click on a "first search" element with selector "[data-testid='tool-disclosure'] > summary >> nth=0"
    Then I should see a "formatted first search input" element with selector "[data-testid='tool-disclosure'][open] [data-testid='tool-history-controls'] > div:first-child:has-text('filter: [title[Index]]')"
    And I should see a "result in the first search card" element with selector "[data-testid='tool-disclosure'][open] [data-testid='tool-history-controls'] > div:last-child:has-text('Index')"
    When I hover on a "formatted first search input" element with selector "[data-testid='tool-disclosure'][open] [data-testid='tool-history-controls'] > div:first-child"
    And I capture the current window as "tools-<theme>-expanded.png"
    And I click on "collapse command and work" elements with selectors:
      | element description | selector |
      | command | [data-testid='tool-disclosure'][open] > summary |
      | work | [data-testid='work-disclosure'] > summary |
    Then I should see "FINAL_TOOL_SUMMARY" text in "[data-testid='assistant-message']" or its frames
    When I scroll a "conversation" element with selector "[data-testid='conversation-viewport']" to the top
    Then the element with selector "[data-memeloop-turn-anchor='true']" should lie inside viewport "[data-testid='conversation-viewport']"
    When I reload the current window
    Then I should see a "restored collapsed work" element with selector "[data-testid='work-disclosure']:not([open])"
    When I focus on a "completed work summary" element with selector "[data-testid='work-disclosure'] > summary"
    And I press "Enter" key
    Then I should see a "keyboard expanded work" element with selector "[data-testid='work-disclosure'][open]"
    Then I should see a "second restored tool command" element with selector "[data-testid='work-disclosure'] [data-testid='tool-disclosure'] >> nth=1"
    When I click on a "collapse completed work" element with selector "[data-testid='work-disclosure'] > summary"
    Then there should be between 1 and 1 elements matching "[data-testid='conversation-timeline'] [aria-posinset]" with distinct "aria-posinset" attributes
    When I click on a "turn marker" element with selector "[data-testid='conversation-timeline'] [aria-posinset='1']"
    Then I should see a "selected turn marker" element with selector "[data-testid='conversation-timeline'] [aria-posinset='1'][aria-current='location']"
    And the element with selector "[data-memeloop-turn-anchor='true']:focus" should lie inside viewport "[data-testid='conversation-viewport']"
    And I should see a "collapsed completed work" element with selector "[data-testid='work-disclosure']:not([open])"

    Examples:
      | theme |
      | light |
      | dark |
