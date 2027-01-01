// @vitest-environment node
import { createLLMProviderFromAccountRoute } from '@memeloop/ai-sdk';
import { collectPortableLlmTextResponse, type PortableLlmRequest, type ProviderAccountConfig } from 'memeloop';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { MockOpenAIServer } from '../supports/mockOpenAI';
import { bindMockWikiWorkspace, lastWikiSearch } from './mockWiki';

const workspaceId = '-VPTqPdNOEZHGO5vkwllY';
const missingWiki = 'Wiki workspace not found. Use wiki-list to choose a workspaceId.';

describe('Wiki provider fixtures', () => {
  it('binds native and scripted calls once, without changing negative cases or note text', async () => {
    const slot = '{{wikiWorkspaceId}}';
    const id = 'quoted"wiki\\$&';
    const resolve = vi.fn(async () => id);
    const put = { workspaceId: slot, title: 'Note', text: slot };
    const script = { source: `export default () => ({ workspaceId: ${slot} })` };
    const missing = { workspaceId: 'missing', mode: 'filter', filter: '[title[Index]]' };
    await bindMockWikiWorkspace([
      { toolCall: { name: 'tiddler-put', arguments: put } },
      { toolCall: { name: 'run-tool-script', arguments: script } },
      { toolCall: { name: 'tiddler-search', arguments: missing } },
    ], resolve);
    expect(resolve).toHaveBeenCalledTimes(1);
    expect(put).toEqual({ workspaceId: id, title: 'Note', text: slot });
    expect(script.source).toBe(`export default () => ({ workspaceId: ${JSON.stringify(id)} })`);
    expect(missing.workspaceId).toBe('missing');
  });

  it('matches the latest vector result to its own call and rejects stale or unrelated results', () => {
    const input = { workspaceId, mode: 'vector', query: 'weather', threshold: 0.7 };
    const call = { id: 'vector', function: { name: 'tiddler-search', arguments: JSON.stringify(input) } };
    const result = { role: 'tool' as const, tool_call_id: call.id, content: JSON.stringify({ workspaceId, mode: 'vector', tiddlers: [] }) };
    const messages = [{ role: 'assistant' as const, content: null, tool_calls: [call] }, result];
    expect(lastWikiSearch({ messages }, workspaceId, 'vector')).toEqual({ items: [], threshold: 0.7 });
    expect(() => lastWikiSearch({ messages }, 'another-wiki', 'vector')).toThrow();
    expect(() => lastWikiSearch({ messages: [...messages, { ...result, tool_call_id: 'other' }] }, workspaceId, 'vector')).toThrow('Unpaired');
  });
});

describe('Mock OpenAI Server', () => {
  let server: MockOpenAIServer;

  beforeAll(async () => {
    const rules = [
      // Call 1: Wiki search tool use
      {
        stream: false,
        toolCall: {
          name: 'tiddler-search',
          arguments: { workspaceId, mode: 'filter', filter: '[title[Index]]' },
        },
      },
      // Call 2: Wiki search explanation
      {
        response: '在 TiddlyWiki 中，Index 条目提供了编辑卡片的方法说明，点击右上角的编辑按钮可以开始对当前卡片进行编辑。',
        stream: false,
      },
      // Call 3: Missing workspace (will fail)
      {
        toolCall: {
          name: 'tiddler-put',
          arguments: { workspaceId: 'test-expected-to-fail', title: 'testNote', text: 'test' },
        },
        stream: false,
      },
      // Call 4: Wiki operation with wiki workspace (will succeed)
      {
        toolCall: {
          name: 'tiddler-put',
          arguments: { workspaceId, title: 'test', text: '这是测试内容' },
        },
        stream: false,
      },
      // Call 5: Wiki operation confirmation
      {
        response: '已成功在工作区 wiki 中创建条目 "test"。',
        stream: false,
      },
      // Call 6: General test response
      {
        response: '这是一个测试响应。',
        stream: false,
      },
    ];

    server = new MockOpenAIServer(undefined, rules);
    await server.start();
  });

  beforeEach(async () => {
    // Reset call count before each test
    await fetch(`${server.baseUrl}/reset`, { method: 'POST' });
  });

  afterAll(async () => {
    await server.stop();
  });

  it('should return valid chat completion with tool call (first API call)', async () => {
    const response = await fetch(`${server.baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer test-key',
      },
      body: JSON.stringify({
        model: 'test-model',
        messages: [
          {
            role: 'user',
            content: '搜索 wiki 中的 index 条目并解释',
          },
        ],
      }),
    });

    expect(response.status).toBe(200);

    const data = await response.json();
    expect(data).toHaveProperty('id');
    expect(data).toHaveProperty('object', 'chat.completion');
    expect(data).toHaveProperty('created');
    expect(data).toHaveProperty('model', 'test-model'); // Verify it returns the requested model
    expect(data).toHaveProperty('choices');
    expect(data.choices).toHaveLength(1);
    expect(data.choices[0]).toHaveProperty('message');
    expect(data.choices[0].message).toHaveProperty('tool_calls');
    expect(data.choices[0].message.tool_calls).toEqual([expect.objectContaining({
      type: 'function',
      function: {
        name: 'tiddler-search',
        arguments: JSON.stringify({ workspaceId, mode: 'filter', filter: '[title[Index]]' }),
      },
    })]);
    expect(data.choices[0].finish_reason).toBe('tool_calls');
  });

  it('should return valid chat completion with tool result response (second API call)', async () => {
    await fetch(`${server.baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'test-model', messages: [{ role: 'user', content: 'Search wiki' }] }),
    });
    const response = await fetch(`${server.baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer test-key',
      },
      body: JSON.stringify({
        model: 'test-model', // Use the same model as in feature test
        messages: [
          {
            role: 'user',
            content: '搜索 wiki 中的 index 条目并解释',
          },
          {
            role: 'assistant',
            content: null,
            tool_calls: [{
              id: 'call_wiki_search',
              type: 'function',
              function: {
                name: 'tiddler-search',
                arguments: JSON.stringify({ workspaceId, mode: 'filter', filter: '[title[Index]]' }),
              },
            }],
          },
          {
            role: 'tool',
            tool_call_id: 'call_wiki_search',
            content: missingWiki,
          },
        ],
      }),
    });

    expect(response.status).toBe(200);

    const data = await response.json();
    expect(data.choices[0].message.role).toBe('assistant');
    expect(data.choices[0].message.content).toContain('TiddlyWiki 中，Index 条目提供了编辑卡片');
    expect(data.choices[0].message.tool_calls).toBeUndefined();
    expect(data.choices[0].finish_reason).toBe('stop');
    expect(server.getLastRequest()?.messages.at(-1)).toEqual(expect.objectContaining({
      role: 'tool',
      tool_call_id: 'call_wiki_search',
      content: missingWiki,
    }));
    expect(data.model).toBe('test-model'); // Verify it returns the requested model
  });

  it('should work with different model names (first API call)', async () => {
    const response = await fetch(`${server.baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer test-key',
      },
      body: JSON.stringify({
        model: 'custom-model-name',
        messages: [
          {
            role: 'user',
            content: 'Hello',
          },
        ],
      }),
    });

    expect(response.status).toBe(200);

    const data = await response.json();
    expect(data.model).toBe('custom-model-name');
    expect(data.choices[0].message.role).toBe('assistant');
    // First call returns a native tiddler-search tool call, not the Hello response.
    expect(data.choices[0].message.content).toBeNull();
    expect(data.choices[0].message.tool_calls[0].function).toEqual({
      name: 'tiddler-search',
      arguments: JSON.stringify({ workspaceId, mode: 'filter', filter: '[title[Index]]' }),
    });
  });

  it('should support streaming response (first API call)', async () => {
    const response = await fetch(`${server.baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer test-key',
      },
      body: JSON.stringify({
        model: 'test-model',
        stream: true,
        messages: [
          {
            role: 'user',
            content: 'Hello',
          },
        ],
      }),
    });

    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('text/plain; charset=utf-8');

    const reader = response.body?.getReader();
    const decoder = new TextDecoder();
    let chunks = '';

    if (reader) {
      let done = false;
      while (!done) {
        const { value, done: readerDone } = await reader.read();
        done = readerDone;
        if (value) {
          chunks += decoder.decode(value);
        }
      }
    }

    expect(chunks).toContain('data:');
    expect(chunks).toContain('[DONE]');
    expect(chunks).toContain('chat.completion.chunk');
    // First call returns tiddler-search tool use (check for JSON-escaped content)
    expect(chunks).toContain('tiddler-search');
  });

  it('should reproduce exact three-call conversation (wiki search + wiki operation)', async () => {
    // Call 1: First API call returns a native tiddler-search tool call.
    let res = await fetch(`${server.baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer test-key' },
      body: JSON.stringify({ model: 'test-model', messages: [{ role: 'user', content: '搜索 wiki 中的 index 条目并解释' }] }),
    });

    expect(res.status).toBe(200);
    let data = await res.json();
    expect(data.choices[0].message.content).toBeNull();
    expect(data.choices[0].message.tool_calls[0].function).toEqual({
      name: 'tiddler-search',
      arguments: JSON.stringify({ workspaceId, mode: 'filter', filter: '[title[Index]]' }),
    });

    // Call 2: Second API call returns explanation
    res = await fetch(`${server.baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer test-key' },
      body: JSON.stringify({
        model: 'test-model',
        messages: [
          { role: 'user', content: '搜索 wiki 中的 index 条目并解释' },
          {
            role: 'assistant',
            content: null,
            tool_calls: [{
              id: 'call_wiki_search',
              type: 'function',
              function: {
                name: 'tiddler-search',
                arguments: JSON.stringify({ workspaceId, mode: 'filter', filter: '[title[Index]]' }),
              },
            }],
          },
          { role: 'tool', tool_call_id: 'call_wiki_search', content: JSON.stringify({ workspaceId, mode: 'filter', tiddlers: [{ title: 'Index' }] }) },
        ],
      }),
    });

    expect(res.status).toBe(200);
    data = await res.json();
    expect(String(data.choices[0].message.content)).toContain('TiddlyWiki 中，Index 条目提供了编辑卡片的方法说明');

    expect(lastWikiSearch(server.getLastRequest(), workspaceId, 'filter').items).toEqual([{ title: 'Index' }]);

    // Call 3: The provider requests a write with a deliberately invalid ID.
    res = await fetch(`${server.baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer test-key' },
      body: JSON.stringify({
        model: 'test-model',
        messages: [
          { role: 'user', content: '在 wiki 里创建一个新笔记，内容为 test' },
        ],
      }),
    });

    expect(res.status).toBe(200);
    data = await res.json();
    expect(data.choices[0].message.content).toBeNull();
    expect(data.choices[0].message.tool_calls[0].function).toEqual({
      name: 'tiddler-put',
      arguments: JSON.stringify({ workspaceId: 'test-expected-to-fail', title: 'testNote', text: 'test' }),
    });
  });

  it('integrates the mock server with the exact canonical account route', async () => {
    // Reuse the existing server and update its rules to a single streaming rule
    const streamingRule = [{ response: 'chunkA<stream_split>chunkB<stream_split>chunkC', stream: true }];
    server.setRules(streamingRule);

    const route = {
      modelId: 'logical-test-model',
      wireModelId: 'test-model',
      apiMode: 'chat-completions' as const,
    };
    const account: ProviderAccountConfig = {
      providerId: 'test-provider',
      providerType: 'openai-compatible',
      baseUrl: `${server.baseUrl}/v1`,
      models: [route],
      enabled: true,
    };
    const provider = await createLLMProviderFromAccountRoute({
      account,
      route,
      apiKey: 'test-key',
    });
    const request: PortableLlmRequest = {
      providerId: account.providerId,
      logicalModelId: route.modelId,
      wireModelId: route.wireModelId,
      apiMode: route.apiMode,
      messages: [{ role: 'user', content: 'Start streaming' }],
      stream: true,
    };

    const response = await provider.chat(request);
    expect(await collectPortableLlmTextResponse(response)).toBe('chunkAchunkBchunkC');
    expect(server.getLastRequest()?.model).toBe('test-model');
  });
});
