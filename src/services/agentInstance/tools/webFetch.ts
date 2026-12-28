/**
 * Web Fetch Tool — fetches external web content using Electron's net module.
 */
import { DEFAULT_WEB_FETCH_CONTENT_CHARACTERS } from '@/constants/externalAPI';
import { logger } from '@services/libs/log';
import { net } from 'electron';
import { convert } from 'html-to-text';
import type { ToolExecutionResult } from 'memeloop';
import { z } from 'zod/v4';
import { defineDesktopTool } from './defineToolDefinition';

export const WebFetchParameterSchema = z.object({
  toolResultDuration: z.number().optional().default(1).meta({ title: 'Tool result duration', description: 'Rounds this result stays in context' }),
  maxContentLength: z.number().optional().default(DEFAULT_WEB_FETCH_CONTENT_CHARACTERS).meta({
    title: 'Max content length',
    description: 'Maximum characters to return from fetched content',
  }),
}).meta({ title: 'Web Fetch Config', description: 'Configuration for web fetch tool' });

export type WebFetchParameter = z.infer<typeof WebFetchParameterSchema>;

const WebFetchToolSchema = z.strictObject({
  url: z.url({ protocol: /^https?$/u }).meta({ title: 'URL', description: 'The HTTP or HTTPS URL to fetch.' }),
  format: z.enum(['text', 'html']).optional().describe('Return plain text (default) or raw HTML.'),
  timeoutMs: z.number().int().min(100).max(120_000).optional().describe('Timeout in milliseconds, including reading the response. Defaults to 30000.'),
}).meta({
  title: 'web-fetch',
  description: 'Fetch a web page as plain text or raw HTML.',
  examples: [{ url: 'https://tiddlywiki.com/#HelloThere', format: 'text' }],
});

/**
 * Parse HTML rather than filtering it with regular expressions. The parser handles
 * malformed markup without allowing nested or unusual closing tags to bypass the
 * script/style exclusion rules.
 */
export function htmlToText(html: string): string {
  return convert(html, {
    wordwrap: false,
    selectors: [
      { selector: 'script', format: 'skip' },
      { selector: 'style', format: 'skip' },
    ],
  })
    // Keep decoded angle brackets inert if this plain-text result is later embedded
    // into HTML or Markdown by an agent consumer.
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

async function executeWebFetch(
  { url, format = 'text', timeoutMs = 30_000 }: z.infer<typeof WebFetchToolSchema>,
  maxContentLength: number,
  operationSignal: AbortSignal,
): Promise<ToolExecutionResult> {
  operationSignal.throwIfAborted();
  logger.debug('Fetching web content', { url });

  const deadline = new AbortController();
  const signal = AbortSignal.any([operationSignal, deadline.signal]);
  const timer = setTimeout(() => {
    deadline.abort();
  }, timeoutMs);
  try {
    const response = await net.fetch(url, {
      signal,
      headers: {
        'User-Agent': 'TidGi-Desktop/1.0 (AI Agent Web Fetch)',
        Accept: 'text/html,application/xhtml+xml,text/plain,*/*',
      },
    });

    signal.throwIfAborted();
    if (!response.ok) {
      return { success: false, error: `HTTP ${response.status} ${response.statusText} for ${url}` };
    }

    let content = await response.text();
    signal.throwIfAborted();

    if (format === 'text') {
      content = htmlToText(content);
    }

    // Truncate if too long
    if (content.length > maxContentLength) {
      content = content.substring(0, maxContentLength) + `\n\n... (truncated, ${content.length} chars total)`;
    }

    return {
      success: true,
      data: content,
      metadata: { url, contentLength: content.length, format },
    };
  } catch (error) {
    operationSignal.throwIfAborted();
    if (deadline.signal.aborted) return { success: false, error: `Web fetch timed out after ${timeoutMs} ms` };
    return { success: false, error: `Fetch failed: ${error instanceof Error ? error.message : String(error)}` };
  } finally {
    clearTimeout(timer);
  }
}

export const webFetchDefinition = defineDesktopTool({
  toolId: 'webFetch',
  displayName: 'Web Fetch',
  description: 'Fetch content from a URL for external reference',
  configSchema: WebFetchParameterSchema,
  llmToolSchemas: { 'web-fetch': WebFetchToolSchema },

  async onResponseComplete({ toolCall, executeToolCall, config, workflowContext }) {
    if (!toolCall || !toolCall.found || toolCall.toolId !== 'web-fetch') return;
    if (workflowContext.operationSignal?.aborted) return;
    const maxLength = config?.maxContentLength ?? DEFAULT_WEB_FETCH_CONTENT_CHARACTERS;
    await executeToolCall('web-fetch', (parameters, signal) => executeWebFetch(parameters, maxLength, signal));
  },
});
