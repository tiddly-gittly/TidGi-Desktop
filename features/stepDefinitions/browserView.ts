import { DataTable, Then, When } from '@cucumber/cucumber';
import { backOff } from 'exponential-backoff';
import assert from 'node:assert/strict';
import { parseDataTableRows } from '../supports/dataTable';
import { CUCUMBER_GLOBAL_TIMEOUT, PLAYWRIGHT_SHORT_TIMEOUT } from '../supports/timeouts';
import {
  clickElement,
  clickElementWithText,
  elementExists,
  executeTiddlyWikiCode,
  getDOMContent,
  getTextContent,
  isLoaded,
  pressKey,
  typeText,
} from '../supports/webContentsViewHelper';
import type { ApplicationWorld } from './application';

// Backoff configuration for retries
const BACKOFF_OPTIONS = {
  numOfAttempts: 8,
  startingDelay: 200,
  timeMultiple: 1,
  maxDelay: 200,
};

const BROWSER_VIEW_RETRY_DELAY_MS = 100;

Then('the Wiki chat selectors should fit inside the narrow sidebar', async function(this: ApplicationWorld) {
  assert(this.app);
  const layout = await executeTiddlyWikiCode<{ sidebar: number; full: number; clipped: string[] }>(
    this.app,
    `(() => {
      // TW moves the sidebar into a full-width row on smaller screens. The
      // chat inside that row, not the plugin host, owns the 30rem limit.
      const sidebar = document.querySelector('[data-testid="memeloop-wiki-agent-sidebar"] .memeloop-tw-chat--sidebar');
      const bounds = sidebar.getBoundingClientRect();
      const full = document.querySelector('[data-testid="memeloop-wiki-agent-full"] .memeloop-tw-chat--full').getBoundingClientRect();
      const clipped = ['model-selector-button', 'conversation-workspace-select', 'execution-target-select'].filter(id => {
        const picker = sidebar.querySelector('[data-testid="' + id + '"]');
        const box = picker?.getBoundingClientRect();
        return !box || !box.width || !box.height || box.left < bounds.left - 1 || box.right > bounds.right + 1;
      });
      return { sidebar: bounds.width, full: full.width, clipped };
    })()`,
    this.currentWindow,
  );
  assert(layout && layout.sidebar > 0 && layout.sidebar <= 480 && layout.sidebar < layout.full, `Expected a narrow Wiki chat: ${JSON.stringify(layout)}`);
  assert.deepEqual(layout.clipped, [], 'Wiki selectors should fit without horizontal clipping');
});

Then('both Wiki chats should show the latest assistant reply {string}', async function(this: ApplicationWorld, expected: string) {
  assert(this.app);
  // The shared chat may render formatted answers in a same-origin frame. The
  // attachment preview and previous replies must never satisfy this check.
  const script = `(() => {
    const expected = ${JSON.stringify(expected)};
    return ['full', 'sidebar'].filter(surface => {
      const root = document.querySelector('[data-testid="memeloop-wiki-agent-' + surface + '"]');
      const reply = Array.from(root.querySelectorAll('[data-testid="assistant-message"]')).at(-1);
      if (!reply?.getClientRects().length) return false;
      return reply.innerText.includes(expected) || Array.from(reply.querySelectorAll('iframe')).some(frame => {
        const box = frame.getBoundingClientRect();
        return box.width > 0 && box.height > 0 && frame.contentDocument?.body?.innerText.includes(expected);
      });
    });
  })()`;
  await backOff(async () => {
    const visible = await executeTiddlyWikiCode<string[]>(this.app!, script, this.currentWindow);
    assert.deepEqual(visible, ['full', 'sidebar'], `Expected latest Wiki reply: ${expected}`);
  }, { ...BACKOFF_OPTIONS, numOfAttempts: Math.ceil(PLAYWRIGHT_SHORT_TIMEOUT / BACKOFF_OPTIONS.startingDelay) });
});

When('I drag tiddler {string} from {string} to {string} in browser view', async function(this: ApplicationWorld, title: string, source: string, target: string) {
  assert(this.app);
  await backOff(async () => {
    assert(await elementExists(this.app!, source, this.currentWindow), 'Drag source is not ready');
    assert(await elementExists(this.app!, target, this.currentWindow), 'Drop target is not ready');
  }, BACKOFF_OPTIONS);
  const result = await executeTiddlyWikiCode<boolean>(
    this.app,
    `(function() {
    const source = document.querySelector(${JSON.stringify(source)});
    const target = document.querySelector(${JSON.stringify(target)});
    if (!(source instanceof HTMLElement) || !(target instanceof HTMLElement) || source.offsetParent === null || target.offsetParent === null) throw new Error('Missing or hidden drag source or target');
    const dataTransfer = new DataTransfer();
    source.dispatchEvent(new DragEvent('dragstart', {bubbles:true, cancelable:true, dataTransfer}));
    try {
      const payload = dataTransfer.getData('text/vnd.tiddler');
      if (!payload || JSON.parse(payload).title !== ${JSON.stringify(title)}) throw new Error('Drag source did not produce the expected canonical tiddler payload');
      for (const type of ['dragenter', 'dragover', 'drop']) target.dispatchEvent(new DragEvent(type, {bubbles:true, cancelable:true, dataTransfer}));
      return true;
    } finally {
      source.dispatchEvent(new DragEvent('dragend', {bubbles:true, cancelable:true, dataTransfer}));
    }
  })()`,
    this.currentWindow,
  );
  assert.equal(result, true);
});

type BrowserViewBackgroundMode = 'dark' | 'light';

function parseRgbColor(backgroundColor: string): { alpha: number; red: number; green: number; blue: number } | undefined {
  const match = backgroundColor.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?/i);
  if (!match) {
    return undefined;
  }
  return {
    alpha: match[4] === undefined ? 1 : Number(match[4]),
    red: Number(match[1]),
    green: Number(match[2]),
    blue: Number(match[3]),
  };
}

async function assertBrowserViewBodyBackground(
  world: ApplicationWorld,
  expectedMode: BrowserViewBackgroundMode,
): Promise<void> {
  if (!world.app) {
    throw new Error('Application not launched');
  }

  const colorInfo = await executeTiddlyWikiCode<{ backgrounds: string[]; darkPaletteTitle: string; lightPaletteTitle: string; paletteTitle: string }>(
    world.app,
    `(function() {
      const backgrounds = ['body', 'html', '.tc-page-container', '.tc-page-container-inner', '.tc-story-river']
        .map(selector => document.querySelector(selector))
        .filter(Boolean)
        .map(element => window.getComputedStyle(element).backgroundColor || '');
      let paletteTitle = '';
      let darkPaletteTitle = '';
      let lightPaletteTitle = '';
      try {
        if (typeof $tw !== 'undefined' && $tw.wiki) {
          paletteTitle = $tw.wiki.getTiddlerText('$:/palette', '') || '';
          darkPaletteTitle = $tw.wiki.getTiddlerText('$:/config/palette/default-dark', '') || '';
          lightPaletteTitle = $tw.wiki.getTiddlerText('$:/config/palette/default-light', '') || '';
        }
      } catch {
        paletteTitle = '';
      }
      return { backgrounds, darkPaletteTitle, lightPaletteTitle, paletteTitle };
    })()`,
    world.currentWindow,
  );

  if (!colorInfo) {
    throw new Error('Failed to read browser view background color');
  }

  const opaqueDOMBackground = colorInfo.backgrounds.find(color => {
    const parsed = parseRgbColor(color);
    return parsed && parsed.alpha > 0;
  });
  if (!opaqueDOMBackground) {
    const expectedPaletteTitle = expectedMode === 'dark' ? colorInfo.darkPaletteTitle : colorInfo.lightPaletteTitle;
    if (colorInfo.paletteTitle !== expectedPaletteTitle) {
      throw new Error(`Expected ${expectedMode} palette ${expectedPaletteTitle}, got ${colorInfo.paletteTitle}`);
    }
    return;
  }
  const rgb = parseRgbColor(opaqueDOMBackground);
  if (!rgb) {
    throw new Error(`Unexpected background color format: ${colorInfo.backgrounds.join(', ')}; palette=${colorInfo.paletteTitle}`);
  }

  const { red, green, blue } = rgb;
  const isDark = red < 128 && green < 128 && blue < 128;
  const isLight = red > 200 && green > 200 && blue > 200;

  if (expectedMode === 'dark' && !isDark) {
    throw new Error(`Expected dark background in browser view, got ${colorInfo.backgrounds.join(', ')}; palette=${colorInfo.paletteTitle}`);
  }

  if (expectedMode === 'light' && !isLight) {
    throw new Error(`Expected light background in browser view, got ${colorInfo.backgrounds.join(', ')}; palette=${colorInfo.paletteTitle}`);
  }
}

async function clickBrowserViewElementWithRetry(
  world: ApplicationWorld,
  selector: string,
  elementComment: string,
): Promise<void> {
  if (!world.app) {
    throw new Error('Application not launched');
  }

  await backOff(
    async () => {
      const exists = await elementExists(world.app!, selector, world.currentWindow);
      if (!exists) {
        throw new Error(`Element "${elementComment}" with selector "${selector}" not found yet`);
      }

      const hasTextMatch = selector.match(/^(.+):has-text\(['"](.+)['"]\)$/);

      if (hasTextMatch) {
        const baseSelector = hasTextMatch[1];
        const textContent = hasTextMatch[2];
        await clickElementWithText(world.app!, baseSelector, textContent, world.currentWindow);
      } else {
        await clickElement(world.app!, selector, world.currentWindow);
      }
    },
    { ...BACKOFF_OPTIONS, numOfAttempts: 20, startingDelay: 200, maxDelay: 200 },
  ).catch((error: unknown) => {
    throw new Error(`Failed to click ${elementComment} element with selector "${selector}" in browser view: ${String(error)}`);
  });
}

Then('I should see {string} in the browser view content', async function(this: ApplicationWorld, expectedText: string) {
  if (!this.app) {
    throw new Error('Application not launched');
  }

  if (!this.currentWindow) {
    throw new Error('No current window available');
  }

  // A watch-fs update precedes the renderer's IPC load. Count actual poll intervals
  // and charge slow WebContents reads against the same existing step budget.
  const pollBudgetMs = Math.max(0, CUCUMBER_GLOBAL_TIMEOUT - 5000);
  const deadline = performance.now() + pollBudgetMs;
  await backOff(
    async () => {
      const content = await getTextContent(this.app!, this.currentWindow);
      if (!content || !content.includes(expectedText)) {
        throw new Error(`Expected text "${expectedText}" not found`);
      }
    },
    {
      ...BACKOFF_OPTIONS,
      numOfAttempts: 1 + Math.ceil(pollBudgetMs / BROWSER_VIEW_RETRY_DELAY_MS),
      retry: () => performance.now() < deadline,
      startingDelay: BROWSER_VIEW_RETRY_DELAY_MS,
      maxDelay: BROWSER_VIEW_RETRY_DELAY_MS,
    },
  ).catch(async () => {
    let viewUrl: string;
    try {
      viewUrl = this.currentWindow?.url() ?? 'no-url';
    } catch {
      viewUrl = 'no-page';
    }
    const finalContent = await getTextContent(this.app!, this.currentWindow);
    if (finalContent && finalContent.includes(expectedText)) return;
    throw new Error(
      `Expected text "${expectedText}" not found in browser view content (view=${viewUrl}). Actual content: ${finalContent ? finalContent.substring(0, 200) + '...' : 'null'}`,
    );
  });
});

Then('I should see {string} in the browser view DOM', async function(this: ApplicationWorld, expectedText: string) {
  if (!this.app) {
    throw new Error('Application not launched');
  }

  if (!this.currentWindow) {
    throw new Error('No current window available');
  }

  await backOff(
    async () => {
      const domContent = await getDOMContent(this.app!, this.currentWindow);
      if (!domContent || !domContent.includes(expectedText)) {
        throw new Error(`Expected text "${expectedText}" not found in DOM`);
      }
    },
    BACKOFF_OPTIONS,
  ).catch(async () => {
    let viewUrl: string;
    try {
      viewUrl = this.currentWindow?.url() ?? 'no-url';
    } catch {
      viewUrl = 'no-page';
    }
    const finalDomContent = await getDOMContent(this.app!, this.currentWindow);
    throw new Error(
      `Expected text "${expectedText}" not found in browser view DOM (view=${viewUrl}). Actual DOM: ${finalDomContent ? finalDomContent.substring(0, 200) + '...' : 'null'}`,
    );
  });
});

Then('the browser view should be loaded and visible', async function(this: ApplicationWorld) {
  if (!this.app) {
    throw new Error('Application not launched');
  }

  if (!this.currentWindow) {
    throw new Error('No current window available');
  }

  // Use a longer retry window because WebContentsView creation is async and can take
  // several seconds after workspace activation. Each attempt is fast (< 10ms) when the
  // view doesn't exist yet, so we need many more attempts to cover the full wait budget.
  const longRetryAttempts = Math.max(1, Math.floor((CUCUMBER_GLOBAL_TIMEOUT - 4000) / BROWSER_VIEW_RETRY_DELAY_MS));

  await backOff(
    async () => {
      const content = await getTextContent(this.app!, this.currentWindow);
      if (!content || content.trim().length === 0) {
        throw new Error('Browser view content not available yet');
      }
    },
    {
      ...BACKOFF_OPTIONS,
      numOfAttempts: longRetryAttempts,
      startingDelay: BROWSER_VIEW_RETRY_DELAY_MS,
      maxDelay: BROWSER_VIEW_RETRY_DELAY_MS,
    },
  ).catch(async () => {
    // Gather diagnostics for failure analysis
    let diagnostics: string;
    try {
      const loaded = await isLoaded(this.app!, this.currentWindow);
      const content = await getTextContent(this.app!, this.currentWindow);
      diagnostics = `isLoaded=${loaded}, textContent=${content ? `"${content.substring(0, 100)}..."` : 'null'}`;
    } catch (diagError) {
      diagnostics = `diagnostics failed: ${String(diagError)}`;
    }
    throw new Error(
      `Browser view is not loaded or visible after ${longRetryAttempts} attempts ` +
        `(budget: ${Math.round(CUCUMBER_GLOBAL_TIMEOUT / 1000)}s). ${diagnostics}`,
    );
  });
});

When('I click on {string} element in browser view with selector {string}', async function(this: ApplicationWorld, elementComment: string, selector: string) {
  await clickBrowserViewElementWithRetry(this, selector, elementComment);
});

When('I click on {string} elements in browser view with selectors:', async function(this: ApplicationWorld, _elementDescriptions: string, dataTable: DataTable) {
  if (!this.app) {
    throw new Error('Application not launched');
  }

  const rows = dataTable.raw();
  const dataRows = parseDataTableRows(rows, 2);
  const errors: string[] = [];

  if (dataRows[0]?.length !== 2) {
    throw new Error('Table must have exactly 2 columns: | element description | selector |');
  }

  for (const [elementComment, selector] of dataRows) {
    try {
      await clickBrowserViewElementWithRetry(this, selector, elementComment);
    } catch (error) {
      errors.push(`Failed to click ${elementComment} element with selector "${selector}" in browser view: ${error as Error}`);
    }
  }

  if (errors.length > 0) {
    throw new Error(`Failed to click elements in browser view:\n${errors.join('\n')}`);
  }
});

Then('I wait for {string} element in browser view with selector {string}', async function(
  this: ApplicationWorld,
  elementComment: string,
  selector: string,
) {
  if (!this.app) {
    throw new Error('Application not launched');
  }

  await backOff(
    async () => {
      const exists = await elementExists(this.app!, selector, this.currentWindow);
      if (!exists) {
        throw new Error(`Element "${elementComment}" with selector "${selector}" not found yet`);
      }
    },
    { ...BACKOFF_OPTIONS, numOfAttempts: 20, startingDelay: 200 },
  ).catch(() => {
    throw new Error(`Element "${elementComment}" with selector "${selector}" did not appear in browser view after multiple attempts`);
  });
});

When('I type {string} in {string} element in browser view with selector {string}', async function(this: ApplicationWorld, text: string, elementComment: string, selector: string) {
  if (!this.app) {
    throw new Error('Application not launched');
  }

  try {
    await typeText(this.app, selector, text, this.currentWindow);
  } catch (error) {
    throw new Error(`Failed to type in ${elementComment} element with selector "${selector}" in browser view: ${error as Error}`);
  }
});

When('I press {string} in browser view', async function(this: ApplicationWorld, key: string) {
  if (!this.app) {
    throw new Error('Application not launched');
  }

  try {
    await pressKey(this.app, key, this.currentWindow);
  } catch (error) {
    throw new Error(`Failed to press key "${key}" in browser view: ${error as Error}`);
  }
});

Then('I should not see {string} in the browser view content', async function(this: ApplicationWorld, unexpectedText: string) {
  if (!this.app) {
    throw new Error('Application not launched');
  }

  if (!this.currentWindow) {
    throw new Error('No current window available');
  }

  // Wait a bit for UI to update
  await new Promise(resolve => setTimeout(resolve, 500));

  // Check that text does not exist in content
  const content = await getTextContent(this.app, this.currentWindow);
  if (content && content.includes(unexpectedText)) {
    throw new Error(`Unexpected text "${unexpectedText}" found in browser view content`);
  }
});

Then('I should not see a(n) {string} element in browser view with selector {string}', async function(this: ApplicationWorld, elementComment: string, selector: string) {
  if (!this.app) {
    throw new Error('Application not launched');
  }

  if (!this.currentWindow) {
    throw new Error('No current window available');
  }

  await backOff(
    async () => {
      const exists: boolean = await elementExists(this.app!, selector, this.currentWindow);
      if (exists) {
        throw new Error('Element still exists');
      }
    },
    BACKOFF_OPTIONS,
  ).catch(() => {
    throw new Error(`Element "${elementComment}" with selector "${selector}" was found in browser view after multiple attempts, but should not be visible`);
  });
});

Then('I should see a(n) {string} element in browser view with selector {string}', async function(this: ApplicationWorld, elementComment: string, selector: string) {
  if (!this.app) {
    throw new Error('Application not launched');
  }

  if (!this.currentWindow) {
    throw new Error('No current window available');
  }

  await backOff(
    async () => {
      const exists: boolean = await elementExists(this.app!, selector, this.currentWindow);
      if (!exists) {
        throw new Error('Element does not exist yet');
      }
    },
    BACKOFF_OPTIONS,
  ).catch(() => {
    throw new Error(`Element "${elementComment}" with selector "${selector}" not found in browser view after multiple attempts`);
  });
});

Then('I should see {string} elements in browser view with selectors:', async function(this: ApplicationWorld, _elementDescriptions: string, dataTable: DataTable) {
  if (!this.app) {
    throw new Error('Application not launched');
  }

  if (!this.currentWindow) {
    throw new Error('No current window available');
  }

  const rows = dataTable.raw();
  const dataRows = parseDataTableRows(rows, 2);
  const errors: string[] = [];

  if (dataRows[0]?.length !== 2) {
    throw new Error('Table must have exactly 2 columns: | element description | selector |');
  }

  await Promise.all(dataRows.map(async ([elementComment, selector]) => {
    try {
      await backOff(
        async () => {
          const exists: boolean = await elementExists(this.app!, selector, this.currentWindow);
          if (!exists) {
            throw new Error('Element does not exist yet');
          }
        },
        BACKOFF_OPTIONS,
      );
    } catch (error) {
      errors.push(`Element "${elementComment}" with selector "${selector}" not found in browser view: ${error as Error}`);
    }
  }));

  if (errors.length > 0) {
    throw new Error(`Failed to find elements in browser view:\n${errors.join('\n')}`);
  }
});

When('I open tiddler {string} in browser view', async function(this: ApplicationWorld, tiddlerTitle: string) {
  if (!this.app) {
    throw new Error('Application not launched');
  }

  /**
   * Use flat 200 ms retries instead of exponential back-off.
   * During a wiki restart, executeTiddlyWikiCode hangs for ~200 ms per attempt
   * (webContents navigating), then needs a delay before the next try.
   * Flat 200 ms gives ~12 attempts in the 5 s Cucumber step budget, which is
   * enough to bridge the gap when the wiki becomes ready late into the step.
   *
   * After addToStory + pageWidget.refresh, verify the tiddler element is
   * actually visible in the story DOM. On Windows, DOM layout can lag behind
   * the synchronous refresh call, so we check offsetParent !== null to
   * confirm the element is rendered and not detached/display:none.
   */
  const escapedTitleForJs = JSON.stringify(tiddlerTitle);
  await backOff(
    async () => {
      const result = await executeTiddlyWikiCode<{ success: boolean; error?: string; diagnostics?: string[] }>(
        this.app!,
        `(function() {
          const title = ${escapedTitleForJs};
          const tiddler = $tw?.wiki?.getTiddler(title);
          if (!tiddler) {
            return { success: false, error: 'Tiddler not loaded: ' + title };
          }
          const diagnostics = [];
          const bestEffortMutation = (label, mutation) => {
            try { mutation(); } catch (error) {
              diagnostics.push(label + ': ' + String(error).slice(0, 160));
            }
          };
          bestEffortMutation('removeFromStory', () => {
            if ($tw?.wiki?.removeFromStory) $tw.wiki.removeFromStory(title);
          });
          $tw.wiki.addToStory(title, undefined, '$:/StoryList', { openLinkFromOutsideRiver: 'top' });
          if ($tw?.pageWidgetNode?.refresh) {
            const changes = Object.create(null);
            changes['$:/StoryList'] = { modified: true, normal: true };
            changes[title] = { modified: true, normal: true };
            $tw.pageWidgetNode.refresh(changes);
          }
          $tw.hooks?.invokeHook?.('th-page-refreshed');

          // Verify the tiddler is visible in the story DOM
          var element = document.querySelector('[data-tiddler-title="' + title.replace(/"/g, '\\\\"') + '"]');
          if (!element || element.offsetParent === null) {
            return { success: false, error: 'Tiddler not visible in story DOM: ' + title };
          }
          var storyText = (element.textContent || '').trim();
          if (!storyText) {
            return { success: false, error: 'Tiddler has no visible content: ' + title };
          }
          return { success: true, ...(diagnostics.length > 0 ? { diagnostics } : {}) };
        })()`,
        this.currentWindow,
      );
      if (result?.diagnostics?.length) {
        console.warn(`Best-effort browser-view mutations reported: ${result.diagnostics.join('; ').slice(0, 512)}`);
      }
      if (!result?.success) {
        throw new Error(result?.error ?? `Failed to open tiddler ${tiddlerTitle}`);
      }
    },
    { ...BACKOFF_OPTIONS, numOfAttempts: 8, startingDelay: 200, timeMultiple: 1, maxDelay: 200 },
  ).catch((error: unknown) => {
    throw new Error(`Failed to open tiddler "${tiddlerTitle}" in browser view: ${error as Error}`);
  });
});

/**
 * Create a new tiddler with title and optional tags via TiddlyWiki UI.
 * This step handles all the UI interactions: click add button, set title, add tags, and confirm.
 */
When('I create a tiddler {string} with tag {string} in browser view', async function(
  this: ApplicationWorld,
  tiddlerTitle: string,
  tagName: string,
) {
  if (!this.app) {
    throw new Error('Application not launched');
  }

  // Use TiddlyWiki API directly — the DOM-based approach (typeText / pressKey)
  // doesn't reliably trigger TW5's custom input handling for the title editor.
  const script = `(function() {
    var now = $tw.utils.stringifyDate(new Date());
    $tw.wiki.addTiddler(new $tw.Tiddler({
      title: ${JSON.stringify(tiddlerTitle)},
      tags: ${JSON.stringify(tagName)},
      text: '',
      type: 'text/vnd.tiddlywiki',
      created: now,
      modified: now
    }));
    return true;
  })()`;
  await executeTiddlyWikiCode(this.app, script, this.currentWindow);
  // Give syncer time to pick up the change and write to disk
  await new Promise(resolve => setTimeout(resolve, 1500));
});

/**
 * Create a new tiddler with title and custom field via TiddlyWiki UI.
 */
When('I create a tiddler {string} with field {string} set to {string} in browser view', async function(
  this: ApplicationWorld,
  tiddlerTitle: string,
  fieldName: string,
  fieldValue: string,
) {
  if (!this.app) {
    throw new Error('Application not launched');
  }

  // Use TiddlyWiki API directly for reliability.
  const script = `(function() {
    var now = $tw.utils.stringifyDate(new Date());
    var fields = {
      title: ${JSON.stringify(tiddlerTitle)},
      text: '',
      type: 'text/vnd.tiddlywiki',
      created: now,
      modified: now
    };
    fields[${JSON.stringify(fieldName)}] = ${JSON.stringify(fieldValue)};
    $tw.wiki.addTiddler(new $tw.Tiddler(fields));
    return true;
  })()`;
  await executeTiddlyWikiCode(this.app, script, this.currentWindow);
  // Give syncer time to pick up the change and write to disk
  await new Promise(resolve => setTimeout(resolve, 1500));
});

/**
 * Execute TiddlyWiki code in browser view
 * Useful for programmatic wiki operations
 */
When('I execute TiddlyWiki code in browser view: {string}', async function(this: ApplicationWorld, code: string) {
  if (!this.app) {
    throw new Error('Application not launched');
  }

  try {
    // Wrap the code to avoid returning non-serializable objects
    const wrappedCode = `(function() { ${code}; return true; })()`;
    await executeTiddlyWikiCode(this.app, wrappedCode, this.currentWindow);
  } catch (error) {
    throw new Error(`Failed to execute TiddlyWiki code in browser view: ${error as Error}`);
  }
});

Then('image {string} should be loaded in browser view', async function(this: ApplicationWorld, imageName: string) {
  if (!this.app) {
    throw new Error('Application not launched');
  }

  const tiddlerTitle = imageName;
  let lastDiagnostic = '';
  await backOff(
    async () => {
      let isImageLoaded: boolean;
      try {
        const diagnostic = await executeTiddlyWikiCode<{
          loaded: boolean;
          hasContainer: boolean;
          hasImage: boolean;
          src: string;
          complete: boolean;
          naturalWidth: number;
          naturalHeight: number;
          canonicalUri: string;
          diagnostics?: string[];
        }>(
          this.app!,
          `(function() {
              const title = ${JSON.stringify(tiddlerTitle)};
              const container = document.querySelector("[data-tiddler-title='" + title.replace(/'/g, "\\'") + "']");
              if (!container) {
                let mutationDiagnostic = '';
                try {
                  if (typeof $tw !== 'undefined' && $tw.wiki) $tw.wiki.addToStory(title);
                } catch (error) {
                  mutationDiagnostic = String(error).slice(0, 160);
                }
                return {
                  loaded: false,
                  hasContainer: false,
                  hasImage: false,
                  src: '',
                  complete: false,
                  naturalWidth: 0,
                  naturalHeight: 0,
                  canonicalUri: (typeof $tw !== 'undefined' && $tw.wiki && $tw.wiki.getTiddler(title)?.fields?._canonical_uri) || '',
                  ...(mutationDiagnostic ? { diagnostics: ['addToStory: ' + mutationDiagnostic] } : {}),
                };
              }
              const image = container.querySelector('img');
              if (!image) {
                return {
                  loaded: false,
                  hasContainer: true,
                  hasImage: false,
                  src: '',
                  complete: false,
                  naturalWidth: 0,
                  naturalHeight: 0,
                  canonicalUri: (typeof $tw !== 'undefined' && $tw.wiki && $tw.wiki.getTiddler(title)?.fields?._canonical_uri) || '',
                };
              }
              return {
                loaded: Boolean(image.complete && image.naturalWidth > 0 && image.naturalHeight > 0),
                hasContainer: true,
                hasImage: true,
                src: image.currentSrc || image.src || '',
                complete: Boolean(image.complete),
                naturalWidth: Number(image.naturalWidth || 0),
                naturalHeight: Number(image.naturalHeight || 0),
                canonicalUri: (typeof $tw !== 'undefined' && $tw.wiki && $tw.wiki.getTiddler(title)?.fields?._canonical_uri) || '',
              };
            })()`,
          this.currentWindow,
        );
        lastDiagnostic = JSON.stringify(diagnostic);
        if (diagnostic?.diagnostics?.length) {
          console.warn(`Best-effort browser-view mutations reported: ${diagnostic.diagnostics.join('; ').slice(0, 512)}`);
        }
        isImageLoaded = Boolean(diagnostic?.loaded);
      } catch (error) {
        lastDiagnostic = `renderer read failed: ${String(error).slice(0, 160)}`;
        isImageLoaded = false;
      }

      if (!isImageLoaded) {
        throw new Error(`Image ${imageName} is not loaded yet`);
      }
    },
    { numOfAttempts: 100, startingDelay: 150, timeMultiple: 1, maxDelay: 150 },
  ).catch(() => {
    throw new Error(`Image ${imageName} is not loaded correctly in browser view. Last diagnostic: ${lastDiagnostic}`);
  });
});

Then('browser view body background should be {string}', async function(this: ApplicationWorld, mode: string) {
  if (mode !== 'dark' && mode !== 'light') {
    throw new Error(`Unsupported browser view background mode: ${mode}. Use "dark" or "light".`);
  }
  await assertBrowserViewBodyBackground(this, mode);
});
