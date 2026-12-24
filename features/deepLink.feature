Feature: Deep Link
  As a user
  When I use TidGi deep links
  I want them to open the intended page or workspace directly
  So that navigation works without manual switching

  Background:
    Given I remove test ai settings
    Then I launch the TidGi application
    And I wait for the page to load completely
    And I should see a "page body" element with selector "body"

  @deep-link @config-error-button
  Scenario: Missing embeddings configuration opens the default models section
    When I open edit workspace window for workspace with name "wiki"
    And I switch to "editWorkspace" window
    And I wait for the page to load completely
    When I click on a "search and embedding section" element with selector "[data-section-id='search']"
    And I click on a "generate embeddings button" element with selector "[data-testid^='generate-embeddings-button-']"
    And I click on a "default models button" element with selector "button:text-is('默认模型')"
    And I switch to "preferences" window
    Then I should see a "default models section" element with selector "[data-settings-entry-id='defaultModels']"
    And the "default models section" element with selector "[data-settings-entry-id='defaultModels']" should be aligned near the top of its scroll viewport
    When I trigger deep link "tidgi-test://preferences/notifications" as second instance would
    Then I should see a "notifications content section" element with selector "[data-settings-entry-id='notifications']"
    And the "notifications content section" element with selector "[data-settings-entry-id='notifications']" should be aligned near the top of its scroll viewport

  @deep-link
  Scenario: Direct deep links open preferences and agent workspace
    When I trigger deep link "tidgi-test://preferences" as second instance would
    And I switch to "preferences" window
    Then I should see a "general section" element with selector "[data-testid='preference-section-general']"
    When I trigger deep link "tidgi-test://agent" as second instance would
    And I switch to "main" window
    Then I should see a "new tab button" element with selector "[data-tab-id='new-tab-button']"
    When I hide the main window as if closing with runOnBackground
    Then I confirm the "main" window not visible
    And I reopen the main window as second instance would
    Then I confirm the "main" window visible
    And I click on a "new chat button" element with selector "[data-tab-id='new-tab-button']"
    Then I should see a "chat input" element with selector "[data-testid='agent-message-input']"
    When I type "Foreground restore input test" in "chat input" element with selector "[data-testid='agent-message-input']"
