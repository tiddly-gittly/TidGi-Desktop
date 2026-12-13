Feature: TidGi Main Window Reopen
  As a user with tidgi mini window enabled
  I want the wiki WebContentsView to be immediately visible after reopening the main window
  So that I do not have to switch workspace to trigger a repaint

  Background:
    Given I cleanup test wiki so it could create a new one on start
    And I configure tidgi mini window and disable runOnBackground
    When I launch the TidGi application
    And I wait for the page to load completely
    # Wait for workspace to be fully created (git init + git add can be slow)
    Then I wait for "workspace created" log marker "[test-id-WORKSPACE_CREATED]"
    # Wait for the wiki browser view to be ready before any scenario steps run.
    Then the browser view should be loaded and visible
    And I confirm the "main" window browser view is positioned within visible window bounds

  @wiki @window-restore
  Scenario: Wiki WebContentsView is visible immediately after reopening the main window
    # Clear the refresh log markers so we can verify they fire after the reopen
    And I clear log lines containing "[test-id-REFRESH_ACTIVE_VIEW_START]"
    And I clear log lines containing "[test-id-REFRESH_ACTIVE_VIEW_DONE]"
    And I clear log lines containing "[test-id-VIEW_SHOWN]"
    # Close the main window. With tidgi mini window still open, the app stays alive,
    # and reopening the app icon recreates the main BrowserWindow.
    When I close "main" window
    And I confirm the "main" window not visible
    # Reopen as a second-instance launch would (app.emit('second-instance'))
    When I reopen the main window as second instance would
    # Verify the main window is visible again
    Then I confirm the "main" window visible
    And I switch to "main" window
    # refreshActiveWorkspaceView must have been called: this is the key fix being tested
    Then I wait for "refresh active view completed" log marker "[test-id-REFRESH_ACTIVE_VIEW_DONE]"
    # showView must have been called for the wiki workspace in main window
    Then I wait for "view shown" log marker "[test-id-VIEW_SHOWN]"
    # The browser view must be positioned within visible window bounds (not offscreen)
    And I confirm the "main" window browser view is positioned within visible window bounds
    # And it must continue to track the window size after restore. This catches the regression
    # where the restored view was re-attached to a new BrowserWindow but kept its resize listener
    # on the old destroyed window instance.
    When I resize the "main" window to 1180x760
    And I confirm the "main" window browser view fills the window content area


  @wiki @window-restore @hibernation
  Scenario: A wiki woken while main is closed renders its content after reopening
    When I update workspace "wiki" settings:
      | property            | value |
      | hibernateWhenUnused | true  |
    And I click on "add tiddler button and title input" elements in browser view with selectors:
      | element description | selector                                                           |
      | add tiddler button  | button:has(.tc-image-new-button)                                    |
      | title input         | div[data-tiddler-title$='的草稿'] input.tc-titlebar.tc-edit-texteditor |
    And I press "Control+a" in browser view
    And I press "Delete" in browser view
    And I type "WindowRestoreWakeMarker" in "title input" element in browser view with selector "div[data-tiddler-title$='的草稿'] input.tc-titlebar.tc-edit-texteditor"
    And I click on "confirm button" element in browser view with selector "button:has(.tc-image-done-button)"
    Then I should see a "saved restoration marker" element in browser view with selector "div[data-tiddler-title='WindowRestoreWakeMarker']"
    When I create a new wiki workspace with name "wiki2"
    And I click on a "wiki2 workspace" element with selector "div[data-testid^='workspace-']:has-text('wiki2')"
    Then the browser view should be loaded and visible
    And I should see a "hibernated target wiki" element with selector "div[data-testid^='workspace-']:has-text('wiki'):not(:has-text('wiki2'))[data-hibernated='true']"
    And I confirm the "tidgiMiniWindow" window exists
    When I close "main" window
    Then I confirm the "main" window not visible
    When I switch to the viewless hibernated workspace "wiki" from the mini window while main is closed
    And I reopen the main window as second instance would
    Then I confirm the "main" window visible
    And I switch to "main" window
    Then the browser view should be loaded and visible
    And I should see "WindowRestoreWakeMarker" in the browser view content
    And I should see a "restored marker tiddler" element in browser view with selector "div[data-tiddler-title='WindowRestoreWakeMarker']"
    And I confirm the "main" window browser view is positioned within visible window bounds
    When I resize the "main" window to 1180x760
    Then I confirm the "main" window browser view fills the window content area
    And I should see "WindowRestoreWakeMarker" in the browser view content
