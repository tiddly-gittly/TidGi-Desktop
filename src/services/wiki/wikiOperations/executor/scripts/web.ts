import { WikiChannel } from '@/constants/channels';
import type { BrowserWikiAction } from '@services/agentInstance/wikiExtensions/toolsWorker';
import { wikiOperationScripts as common } from './common';

async function generateHTML(title: string, tiddlerDiv: HTMLElement): Promise<string> {
  const clonedDiv = tiddlerDiv.cloneNode(true) as HTMLElement;
  const styleTags = Array.from(document.querySelectorAll('style')).map(style => style.outerHTML).join('\\n');

  const imgTags = clonedDiv.querySelectorAll('img');
  for (const img of Array.from(imgTags)) {
    const source = img.getAttribute('src');
    if (source !== null && !(source.startsWith('http') || source.startsWith('data'))) {
      const response = await fetch(source);
      const blob = await response.blob();
      const reader = new FileReader();
      await new Promise<void>(resolve => {
        reader.onloadend = () => {
          img.setAttribute('src', reader.result as string);
          resolve();
        };
        reader.readAsDataURL(blob);
      });
    }
  }

  return `
    <!DOCTYPE html>
    <html>
      <head>
        <title>${title}</title>
        ${styleTags}
      </head>
      <body>
        ${clonedDiv.outerHTML}
      </body>
    </html>
  `;
}

export const wikiOperationScripts = {
  ...common,
  // One synchronous turn: reject a stale/unsynced view before either template
  // runs. Execute the approved snapshot, never a title supplied by an argument.
  [WikiChannel.executeWikiToolAction]: (payload: BrowserWikiAction, expires: number) =>
    `(() => {
    const { fields, sources, variables, action, result, deadline } = JSON.parse(${JSON.stringify(JSON.stringify({ ...payload, deadline: expires }))});
    if (Date.now() >= deadline || window.meta?.()?.workspace?.id !== variables.workspaceId ||
        typeof $tw === 'undefined' || !$tw.rootWidget || !$tw.wiki) throw new Error('Wiki action view unavailable');
    const wiki = $tw.wiki;
    const changed = () => { throw new Error('Wiki action changed in browser; refresh the view'); };
    const entries = sources.map(([title, shadow]) => {
      const entry = wiki.getTiddler(title);
      if (!entry || entry.isDraft() || (wiki.tiddlerExists(title) ? null : wiki.getShadowSource(title)) !== shadow) changed();
      return entry;
    });
    const declaration = entries[0];
    if (!declaration.hasTag('$:/tags/AI/Tool')) changed();
    for (const [key, value] of Object.entries(fields)) {
      if (declaration.getFieldString(key, '').trim() !== value) changed();
    }
    for (const entry of entries.slice(1)) {
      if (entry.fields.type && entry.fields.type !== 'text/vnd.tiddlywiki') changed();
    }
    if (entries[1].fields.text !== action || entries[2]?.fields.text !== result) changed();
    wiki.invokeActionString(action, null, variables, { parentWidget: $tw.rootWidget });
    return result === undefined ? null : wiki.renderText('text/plain', 'text/vnd.tiddlywiki', result, { variables });
  })()`,
  [WikiChannel.syncProgress]: (message: string) => `
    $tw.wiki.addTiddler({ title: '$:/state/notification/${WikiChannel.syncProgress}', text: ${JSON.stringify(message)} });
    return $tw.notifier.display('$:/state/notification/${WikiChannel.syncProgress}');
  `,

  [WikiChannel.generalNotification]: (message: string) => `
    $tw.wiki.addTiddler({ title: \`$:/state/notification/${WikiChannel.generalNotification}\`, text: ${JSON.stringify(message)} });
    return $tw.notifier.display(\`$:/state/notification/${WikiChannel.generalNotification}\`);
  `,

  [WikiChannel.openTiddler]: (tiddlerName: string) => `
    let trimmedTiddlerName = ${JSON.stringify(tiddlerName)};
    let currentHandlerWidget = $tw.rootWidget;
    let handled = false;
    while (currentHandlerWidget && !handled) {
      const bubbled = currentHandlerWidget.dispatchEvent({ type: "tm-navigate", navigateTo: trimmedTiddlerName, param: trimmedTiddlerName });
      handled = !bubbled;
      currentHandlerWidget = currentHandlerWidget.children?.[0];
    }
    return handled;
  `,
  [WikiChannel.renderTiddlerOuterHTML]: (title: string) => `
    const tiddlerDiv = document.querySelector('div[data-tiddler-title=' + ${JSON.stringify(title)} + ']');
    if (tiddlerDiv) {
      return await (${generateHTML.toString()})(${JSON.stringify(title)}, tiddlerDiv);
    }
    return '';
  `,
} as const;
