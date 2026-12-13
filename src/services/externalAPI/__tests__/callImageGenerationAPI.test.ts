import type { ModelAssignments, ProviderAccountConfig } from 'memeloop';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { generateImageFromProvider } from '../callImageGenerationAPI';

const providerId = 'local-comfy';
const modelId = 'flux';
const account: ProviderAccountConfig = {
  providerId,
  providerType: 'comfyui',
  baseUrl: 'http://127.0.0.1:8188',
  models: [{ modelId, wireModelId: 'flux-dev', apiMode: 'chat-completions' }],
};
const assignments: ModelAssignments = {
  imageGeneration: { providerId, modelId },
};

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('ComfyUI image generation', () => {
  it('returns a ComfyUI plugin requirement error without sending a request', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>();
    vi.stubGlobal('fetch', fetch);

    const response = await generateImageFromProvider(
      'a watercolor landscape',
      assignments,
      new AbortController().signal,
      account,
      'unused-test-key',
    );

    expect(fetch).not.toHaveBeenCalled();
    expect(response).toMatchObject({
      status: 'error',
      images: [],
      logicalModelId: modelId,
      wireModelId: 'flux-dev',
      errorDetail: {
        code: 'IMAGE_GENERATION_FAILED',
        providerId,
        message: 'ComfyUI image generation requires a dedicated provider plugin',
      },
    });
  });
});

describe('OpenAI image endpoints', () => {
  const openAI = { ...account, providerType: 'openai' as const, baseUrl: 'https://images.example.test/v1/' };
  it('sends reference images to the multipart edit endpoint with the wire model', async () => {
    const fetch = vi.fn(async () => new Response(JSON.stringify({ data: [{ b64_json: 'aW1hZ2U=' }] }), { status: 200 }));
    vi.stubGlobal('fetch', fetch);
    const signal = new AbortController().signal;
    await generateImageFromProvider('make it blue', assignments, signal, openAI, 'test-key', {
      referenceImages: [{ data: 'aW1hZ2U=', mimeType: 'image/png', filename: 'reference.png' }],
    });
    expect(fetch).toHaveBeenCalledWith('https://images.example.test/v1/images/edits', expect.objectContaining({ method: 'POST', signal }));
    const request = (fetch.mock.calls[0] as unknown as [string, RequestInit])[1];
    const body = request.body as FormData;
    expect(body.get('model')).toBe('flux-dev');
    expect(body.get('prompt')).toBe('make it blue');
    expect(body.get('image[]')).toMatchObject({ name: 'reference.png', type: 'image/png', size: 5 });
    expect(request.headers).not.toHaveProperty('Content-Type');
  });
  it('uses the generations endpoint without references and refuses text-model fallback', async () => {
    const fetch = vi.fn(async () => new Response(JSON.stringify({ data: [{ b64_json: 'aW1hZ2U=' }] }), { status: 200 }));
    vi.stubGlobal('fetch', fetch);
    const signal = new AbortController().signal;
    await generateImageFromProvider('draw', assignments, signal, openAI, 'test-key');
    expect(fetch).toHaveBeenCalledWith(
      'https://images.example.test/v1/images/generations',
      expect.objectContaining({ body: JSON.stringify({ model: 'flux-dev', prompt: 'draw', n: 1 }) }),
    );
    await expect(generateImageFromProvider('draw', { default: assignments.imageGeneration }, signal, openAI, 'test-key')).rejects.toThrow('No image generation model');
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});
