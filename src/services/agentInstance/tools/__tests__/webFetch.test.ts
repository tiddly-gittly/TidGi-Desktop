// @vitest-environment node
import { net } from 'electron';
import { type ToolExecutionResult, toolSchemaToJsonSchema } from 'memeloop';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { z } from 'zod/v4';

import { htmlToText, webFetchDefinition } from '../webFetch';

const url = 'https://example.test/page';
const schema = webFetchDefinition.llmToolSchemas!['web-fetch'];
const fetchPage = vi.mocked(net.fetch);

async function runFetch(parameters: Record<string, unknown>, signal = new AbortController().signal, maxContentLength?: number) {
  let result: ToolExecutionResult | undefined;
  await webFetchDefinition.onResponseComplete!({
    toolCall: { found: true, toolId: 'web-fetch', parameters },
    workflowContext: {},
    config: { maxContentLength },
    async executeToolCall(name: string, execute: (input: z.infer<typeof schema>, operation: AbortSignal) => Promise<ToolExecutionResult>) {
      expect(name).toBe('web-fetch');
      result = await execute(schema.parse(parameters), signal);
      return true;
    },
  } as never);
  return result;
}

afterEach(() => {
  fetchPage.mockReset();
  vi.useRealTimers();
});

describe('web-fetch', () => {
  it('exposes only supported formats and the same timeout bounds as the CLI', () => {
    const parameters = toolSchemaToJsonSchema(schema);
    expect(Object.keys(parameters.properties as object).sort()).toEqual(['format', 'timeoutMs', 'url']);
    expect(parameters).toMatchObject({
      required: ['url'],
      additionalProperties: false,
      properties: {
        format: { enum: ['text', 'html'] },
        timeoutMs: { type: 'integer', minimum: 100, maximum: 120_000 },
      },
    });
    for (const timeoutMs of [100, 120_000]) expect(schema.safeParse({ url, timeoutMs }).success).toBe(true);
  });

  it.each([
    { url: 'not a URL' },
    { url: 'file:///test' },
    { format: 'markdown' },
    { extractText: true },
    { timeoutMs: 99 },
    { timeoutMs: 120_001 },
    { timeoutMs: 100.5 },
    { timeoutMs: '1000' },
  ])('rejects unsupported input %j', input => {
    expect(schema.safeParse({ url, ...input }).success).toBe(false);
  });

  it.each([undefined, 'text', 'html'])('returns the requested format (%s)', async format => {
    const html = '<p>Hello</p><script>ignored()</script>';
    fetchPage.mockResolvedValueOnce(new Response(html));
    const data = format === 'html' ? html : 'Hello';
    expect(await runFetch(format ? { url, format } : { url })).toEqual({
      success: true,
      data,
      metadata: { url, format: format ?? 'text', contentLength: data.length },
    });
  });

  it('keeps the host output cap and clears the deadline after success or HTTP failure', async () => {
    vi.useFakeTimers();
    fetchPage.mockResolvedValueOnce(new Response('123456')).mockResolvedValueOnce(new Response(null, { status: 404 }));
    expect(await runFetch({ url }, undefined, 3)).toMatchObject({ success: true, data: '123\n\n... (truncated, 6 chars total)' });
    expect(await runFetch({ url })).toMatchObject({ success: false, error: expect.stringContaining('HTTP 404') });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('never starts a fetch if the executor signal is already aborted', async () => {
    const reason = new Error('cancelled before execution');
    await expect(runFetch({ url }, AbortSignal.abort(reason))).rejects.toBe(reason);
    expect(fetchPage).not.toHaveBeenCalled();
  });

  it('passes executor cancellation to Electron and propagates the original reason', async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const reason = new Error('cancelled by host');
    fetchPage.mockImplementationOnce((_url, init) =>
      new Promise((_resolve, reject) => {
        init!.signal!.addEventListener('abort', () => {
          reject(new Error('network cancelled'));
        }, { once: true });
      })
    );
    const pending = runFetch({ url, timeoutMs: 500 }, controller.signal);
    const signal = fetchPage.mock.calls[0][1]!.signal!;
    expect(signal.aborted).toBe(false);
    controller.abort(reason);
    expect(signal.aborted).toBe(true);
    await expect(pending).rejects.toBe(reason);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([undefined, 100])('keeps the deadline (%s ms) active while reading the body', async timeoutMs => {
    vi.useFakeTimers();
    const response = new Response();
    const read = vi.spyOn(response, 'text');
    fetchPage.mockImplementationOnce(async (_url, init) => {
      read.mockImplementation(() =>
        new Promise((_resolve, reject) => {
          init!.signal!.addEventListener('abort', () => {
            reject(new Error('read cancelled'));
          }, { once: true });
        })
      );
      return response;
    });
    const pending = runFetch({ url, timeoutMs });
    const duration = timeoutMs ?? 30_000;
    await vi.advanceTimersByTimeAsync(duration - 1);
    expect(read).toHaveBeenCalledOnce();
    expect(fetchPage.mock.calls[0][1]!.signal!.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await pending).toMatchObject({ success: false, error: `Web fetch timed out after ${duration} ms` });
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('htmlToText', () => {
  it('removes active content while preserving readable page text', () => {
    const result = htmlToText('<style>body { display: none }</style><p>Hello</p><script>alert("xss")</script><p>World</p>');

    expect(result).toContain('Hello');
    expect(result).toContain('World');
    expect(result).not.toContain('display: none');
    expect(result).not.toContain('alert');
  });

  it('does not turn encoded markup into active HTML', () => {
    const result = htmlToText('&lt;script&gt;encoded&lt;/script&gt;');

    expect(result).toBe('&lt;script&gt;encoded&lt;/script&gt;');
    expect(result).not.toContain('<script>');
  });
});
