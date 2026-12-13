import { afterEach, describe, expect, it, vi } from 'vitest';
import { createDesktopAvatarThumbnail, pickDesktopAvatar } from '../desktopAvatarUpload';
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
describe('desktop avatar upload', () => {
  it('rejects invalid input before decoding', async () => {
    const decode = vi.fn();
    vi.stubGlobal('createImageBitmap', decode);
    await expect(createDesktopAvatarThumbnail(new File(['x'], 'bad.svg', { type: 'image/svg+xml' }), new AbortController().signal)).rejects.toThrow('avatar_image_invalid');
    expect(decode).not.toHaveBeenCalled();
  });
  it('crops the decoded image to a bounded PNG and releases the bitmap', async () => {
    const close = vi.fn();
    const drawImage = vi.fn();
    const bitmap = { width: 400, height: 200, close };
    vi.stubGlobal('createImageBitmap', vi.fn().mockResolvedValue(bitmap));
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ drawImage } as unknown as CanvasRenderingContext2D);
    vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockReturnValue('data:image/png;base64,result');
    expect(await createDesktopAvatarThumbnail(new File(['x'], 'avatar.png', { type: 'image/png' }), new AbortController().signal)).toBe('data:image/png;base64,result');
    expect(drawImage).toHaveBeenCalledWith(bitmap, 100, 0, 200, 200, 0, 0, 128, 128);
    expect(close).toHaveBeenCalledOnce();
  });
  it('removes the picker and settles when the conversation is aborted', async () => {
    vi.spyOn(HTMLInputElement.prototype, 'click').mockImplementation(() => {});
    const controller = new AbortController();
    const result = pickDesktopAvatar(controller.signal);
    expect(document.querySelector('input[type=file]')).not.toBeNull();
    controller.abort();
    await expect(result).rejects.toMatchObject({ name: 'AbortError' });
    expect(document.querySelector('input[type=file]')).toBeNull();
  });
});
