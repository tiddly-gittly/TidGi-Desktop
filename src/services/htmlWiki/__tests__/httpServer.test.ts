import http from 'node:http';
import net from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { HtmlWikiHttpServerManager } from '../httpServer';
import type { IHtmlWikiHttpRequest } from '../interface';

const workspace = { id: 'ws-html', enableHTTPAPI: true, port: 0 };

async function getFreePort(): Promise<number> {
  const probe = net.createServer();
  await new Promise<void>(resolve => probe.listen(0, '127.0.0.1', resolve));
  const address = probe.address();
  await new Promise<void>(resolve =>
    probe.close(() => {
      resolve();
    })
  );
  if (address === null || typeof address === 'string') throw new Error('Could not find a free port');
  return address.port;
}

/** Sends a request to the server under test. `end` is false for requests whose body is deliberately never completed. */
function sendRequest(
  port: number,
  options: http.RequestOptions,
  body?: string,
  end = true,
): Promise<{ statusCode: number; body: string }> {
  return new Promise((resolve, reject) => {
    const request = http.request({ host: '127.0.0.1', port, ...options }, response => {
      const chunks: Buffer[] = [];
      response.on('data', chunk => chunks.push(chunk));
      response.on('end', () => {
        resolve({ statusCode: response.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf-8') });
        // A body that is never completed holds its socket open, which would hold up `manager.stop` below.
        if (!end) request.destroy();
      });
    });
    request.on('error', reject);
    request.setTimeout(5000, () => request.destroy(new Error('No response within 5 seconds')));
    if (body !== undefined) request.write(body);
    if (end) request.end();
  });
}

describe('HtmlWikiHttpServerManager', () => {
  const manager = new HtmlWikiHttpServerManager();
  const authorizeHttpRequest = vi.fn<(...args: unknown[]) => Promise<boolean>>();
  const handleHttpRequest = vi.fn<(...args: unknown[]) => Promise<{ statusCode: number; headers: Record<string, string>; body: string }>>();
  const htmlWikiService = { authorizeHttpRequest, handleHttpRequest } as never;
  let port: number;

  beforeEach(async () => {
    port = await getFreePort();
    authorizeHttpRequest.mockReset();
    handleHttpRequest.mockReset();
  });

  afterEach(async () => {
    await manager.stop(workspace.id);
  });

  it('rejects a request before its body arrives when it is not authorized', async () => {
    authorizeHttpRequest.mockResolvedValue(false);
    await manager.start({ ...workspace, port } as never, htmlWikiService);

    // The body is announced as 1 MB but only its first bytes are ever sent.
    const request = sendRequest(port, { method: 'PUT', headers: { 'content-length': String(1024 * 1024) } }, 'partial', false);
    await expect(request).resolves.toEqual({ statusCode: 403, body: 'Forbidden' });
    expect(authorizeHttpRequest).toHaveBeenCalledWith(workspace.id, { headers: expect.any(Object), method: 'PUT', url: '/' });
    expect(handleHttpRequest).not.toHaveBeenCalled();
  });

  it('passes the whole body of an authorized request to the handler', async () => {
    authorizeHttpRequest.mockResolvedValue(true);
    handleHttpRequest.mockResolvedValue({ statusCode: 204, headers: { 'X-TidGi-HTML-Revision': '1-2' }, body: '' });
    await manager.start({ ...workspace, port } as never, htmlWikiService);
    const largeBody = '<html><body>' + 'x'.repeat(1024 * 1024) + '</body></html>';

    const response = await sendRequest(port, { method: 'PUT', path: '/tidgi-html-sync/file', headers: { host: '192.168.1.20:5212' } }, largeBody);

    expect(response).toEqual({ statusCode: 204, body: '' });
    const [workspaceID, request] = handleHttpRequest.mock.calls[0] as [string, IHtmlWikiHttpRequest];
    expect(workspaceID).toBe('ws-html');
    expect(request).toMatchObject({ body: largeBody, method: 'PUT', url: '/tidgi-html-sync/file', headers: { host: '192.168.1.20:5212' } });
  });

  it('does not reveal error details in the response', async () => {
    authorizeHttpRequest.mockResolvedValue(true);
    handleHttpRequest.mockRejectedValue(new Error('HTML wiki file does not exist: /Users/someone/private/wiki.html'));
    await manager.start({ ...workspace, port } as never, htmlWikiService);

    const response = await sendRequest(port, { method: 'GET' });

    expect(response).toEqual({ statusCode: 500, body: 'Internal Server Error' });
  });
});
