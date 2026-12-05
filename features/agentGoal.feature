Feature: Persistent agent goals
  Background:
    Given I add test ai settings
    And I have started the mock OpenAI server without rules
    When I launch the TidGi application
    And I wait for the page to load completely
    And I click on an "agent workspace" element with selector "[data-testid='workspace-agent']"
    And I click on a "new chat tab" element with selector "[data-tab-id='new-tab-button']"
    Then I should see a "message input" element with selector "[data-testid='agent-message-input']"

  @agent @mockOpenAI @agentGoal
  Scenario: A goal continues after an ordinary reply and finishes with verified evidence
    Given I add mock OpenAI responses:
      | response | stream | embedding | toolName | toolArguments |
      | GOAL_FIRST_ROUND_PROGRESS | false | | | |
      | | false | | goal | {"action":"complete","evidence":"GOAL_VERIFIED_TWO_ROUNDS"} |
      | GOAL_FINAL_RESULT | false | | | |
    When I click on a "conversation actions" element with selector "[data-testid='agent-attach-button']"
    And I click on a "goal button" element with selector "[data-testid='workflow-action-goal']"
    And I type "GOAL_ACCEPTANCE: Complete a two-round interface check." in "goal objective" element with selector "[role='dialog'] textarea:not([readonly])"
    And I click on a "start goal" element with selector "[role='dialog'] button:has-text('开始目标')"
    Then I should see a "completed goal" element with selector "[role='dialog'] .MuiChip-label:has-text('已完成')"
    And I should see a "completion evidence" element with selector "[role='dialog'] p:has-text('GOAL_VERIFIED_TWO_ROUNDS')"
    When I click on a "return to conversation" element with selector "[role='dialog'] button:has-text('返回')"
    Then I should see "GOAL_FIRST_ROUND_PROGRESS" text in "[data-testid='message-bubble']" or its frames
    And I should see "GOAL_FINAL_RESULT" text in "[data-testid='message-bubble']" or its frames
    When I reload the current window
    And I click on a "conversation actions" element with selector "[data-testid='agent-attach-button']"
    And I click on a "goal button" element with selector "[data-testid='workflow-action-goal']"
    Then I should see a "restored completion evidence" element with selector "[role='dialog'] p:has-text('GOAL_VERIFIED_TWO_ROUNDS')"

  @agent @agentGoal @agentLoopScript
  Scenario: The selected MJS workflow supplies the goal control
    When I click on a "tab list" element with selector "[data-testid='tab-list-button']"
    And I right-click on a "conversation tab" element with selector "[data-tab-id][data-tab-type='chat']"
    And I click on an "edit definition" element with selector "[data-testid='edit-definition-menu-item']"
    Then I should see a "script source editor" element with selector ".MuiFormControl-root:has(> label:text-is('JavaScript 源码')) textarea:not([readonly])"
    When I clear text in "script source" element with selector ".MuiFormControl-root:has(> label:text-is('JavaScript 源码')) textarea:not([readonly])"
    And I type "export const capabilities = { composerActions: [{ id: 'brief', kind: 'text', label: 'Workflow brief: ReviewTheCompleteQuarterlyWorkspaceReportWithAllCalendarEntriesOpenTasksProjectNotesAndFollowUpDecisions', fieldLabel: 'Brief' }] }; export default function run(ctx) { ctx.finish(ctx.profile.agentFrameworkConfig.workflowInputs.brief); }" in "script source" element with selector ".MuiFormControl-root:has(> label:text-is('JavaScript 源码')) textarea:not([readonly])"
    And I click on a "save script" element with selector "button:has-text('保存脚本')"
    Then I should see a "saved script notice" element with selector "[role='alert']:has-text('脚本已保存')"
    When I click on a "tab list" element with selector "[data-testid='tab-list-button']"
    And I click on a "conversation tab" element with selector "[data-tab-id][data-tab-type='chat']"
    And I click on a "conversation actions" element with selector "[data-testid='agent-attach-button']"
    Then I should not see a "goal button" element with selector "[data-testid='workflow-action-goal']"
    And I should see a "compact action panel" element with selector ".MuiPopover-paper:has([data-testid='attachment-listbox'])" with CSS property "width" equal to "360px"
    And I capture the current window as "composer-actions.png"
    When I type "brief" in "actions search" element with selector "[data-testid='attachment-autocomplete-input']"
    And I click on a "workflow brief" element with selector "[data-testid='workflow-action-brief']"
    And I type "MJS_CHAT_BRIEF_RESULT" in "brief" element with selector "[role='dialog'] textarea:not([readonly])"
    And I click on a "save brief" element with selector "[role='dialog'] button:text-is('保存')"
    Then I should not see a "brief dialog" element with selector "[role='dialog']"
    When I type "Run this workflow." in "message input" element with selector "[data-testid='agent-message-input']"
    And I press "Enter" key
    Then I should see "MJS_CHAT_BRIEF_RESULT" text in "[data-testid='message-bubble']" or its frames
    When I click on a "tab list" element with selector "[data-testid='tab-list-button']"
    And I right-click on a "conversation tab" element with selector "[data-tab-id][data-tab-type='chat']"
    And I click on an "edit definition" element with selector "[data-testid='edit-definition-menu-item']"
    And I clear text in "script source" element with selector ".MuiFormControl-root:has(> label:text-is('JavaScript 源码')) textarea:not([readonly])"
    And I type "export const capabilities = { goal: true, composerActions: [{ id: 'goal', kind: 'text', label: 'Goal', handler: 'goal' }] }; export default async function run(ctx) { await ctx.goal.complete('MJS_GOAL_EVIDENCE'); ctx.finish('MJS_GOAL_RESULT'); }" in "script source" element with selector ".MuiFormControl-root:has(> label:text-is('JavaScript 源码')) textarea:not([readonly])"
    And I click on a "save script" element with selector "button:has-text('保存脚本')"
    Then I should see a "saved script notice" element with selector "[role='alert']:has-text('脚本已保存')"
    When I click on a "tab list" element with selector "[data-testid='tab-list-button']"
    And I click on a "conversation tab" element with selector "[data-tab-id][data-tab-type='chat']"
    And I click on a "conversation actions" element with selector "[data-testid='agent-attach-button']"
    And I click on a "goal button" element with selector "[data-testid='workflow-action-goal']"
    And I type "Run the saved custom loop and record its result." in "goal objective" element with selector "[role='dialog'] textarea:not([readonly])"
    And I click on a "start goal" element with selector "[role='dialog'] button:has-text('开始目标')"
    Then I should see a "script completion evidence" element with selector "[role='dialog'] p:has-text('MJS_GOAL_EVIDENCE')"
    When I click on a "return to conversation" element with selector "[role='dialog'] button:has-text('返回')"
    Then I should see "MJS_GOAL_RESULT" text in "[data-testid='message-bubble']" or its frames
    When I reload the current window
    Then I should see "MJS_GOAL_RESULT" text in "[data-testid='message-bubble']" or its frames
    When I use a touch viewport of 320 by 760
    And I tap on a "conversation actions" element with selector "[data-testid='agent-attach-button']"
    Then I should see a "narrow action panel" element with selector ".MuiPopover-paper:has([data-testid='attachment-listbox'])" with CSS property "width" equal to "288px"
    And I capture the current window as "composer-actions-narrow.png"

  @agent @mockOpenAI @agentGoal
  Scenario: A streaming goal stays paused after reload and resumes to completion
    Given I add mock OpenAI responses:
      | response | stream | embedding | toolName | toolArguments |
      | GOAL_PAUSE_PROGRESS<stream_split>GOAL_PENDING | true | | | |
      | | false | | goal | {"action":"complete","evidence":"GOAL_RESUMED_EVIDENCE"} |
      | GOAL_RESUMED_RESULT | false | | | |
    When I click on a "conversation actions" element with selector "[data-testid='agent-attach-button']"
    And I click on a "goal button" element with selector "[data-testid='workflow-action-goal']"
    And I type "Verify pause and resume." in "goal objective" element with selector "[role='dialog'] textarea:not([readonly])"
    And I click on a "start goal" element with selector "[role='dialog'] button:has-text('开始目标')"
    Then I should see "GOAL_PAUSE_PROGRESS" text in "[data-testid='message-bubble']" or its frames
    When I click on a "pause goal" element with selector "[role='dialog'] button:has-text('暂停')"
    Then I should see a "paused goal" element with selector "[role='dialog'] .MuiChip-label:has-text('已暂停')"
    When I click on a "return to conversation" element with selector "[role='dialog'] button:has-text('返回')"
    And I reload the current window
    And I click on a "conversation actions" element with selector "[data-testid='agent-attach-button']"
    And I click on a "goal button" element with selector "[data-testid='workflow-action-goal']"
    Then I should see a "restored paused goal" element with selector "[role='dialog'] .MuiChip-label:has-text('已暂停')"
    When I click on a "resume goal" element with selector "[role='dialog'] button:has-text('继续')"
    Then I should see a "resumed completion evidence" element with selector "[role='dialog'] p:has-text('GOAL_RESUMED_EVIDENCE')"
    When I click on a "return to conversation" element with selector "[role='dialog'] button:has-text('返回')"
    Then I should see "GOAL_RESUMED_RESULT" text in "[data-testid='message-bubble']" or its frames

  @agent @mockOpenAI @agentGoal @scheduled-execution
  Scenario: A scheduled message executes through the durable model runtime
    Given I add mock OpenAI responses:
      | response | stream | embedding | toolName | toolArguments |
      | SCHEDULE_ACCEPTANCE_RESULT | false | | | |
    When I schedule a one-shot message for the current test conversation
    Then I should see "SCHEDULE_ACCEPTANCE_REQUEST" text in "[data-testid='message-bubble']" or its frames
    And I should see "SCHEDULE_ACCEPTANCE_RESULT" text in "[data-testid='message-bubble']" or its frames
    When I reload the current window
    Then I should see "SCHEDULE_ACCEPTANCE_RESULT" text in "[data-testid='message-bubble']" or its frames
