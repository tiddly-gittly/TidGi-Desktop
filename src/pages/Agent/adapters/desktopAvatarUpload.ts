/** System picker -> bounded PNG thumbnail -> existing durable conversation metadata command. */
export function pickDesktopAvatar(signal: AbortSignal): Promise<File | undefined> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = 'image/png,image/jpeg,image/webp,image/gif';
    input.style.display = 'none';
    document.body.append(input);
    const cleanup = () => {
      input.remove();
      signal.removeEventListener('abort', abort);
    };
    const abort = () => {
      cleanup();
      reject(signal.reason instanceof Error ? signal.reason : new DOMException('Avatar selection cancelled', 'AbortError'));
    };
    input.addEventListener('change', () => {
      const file = input.files?.[0];
      cleanup();
      resolve(file);
    }, { once: true });
    input.addEventListener('cancel', () => {
      cleanup();
      resolve(undefined);
    }, { once: true });
    signal.addEventListener('abort', abort, { once: true });
    input.click();
  });
}

export async function createDesktopAvatarThumbnail(file: File, signal: AbortSignal): Promise<string> {
  signal.throwIfAborted();
  if (!['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(file.type) || file.size > 16 * 1024 * 1024 || file.size === 0) throw new Error('avatar_image_invalid');
  const image = await createImageBitmap(file);
  try {
    signal.throwIfAborted();
    const canvas = document.createElement('canvas');
    canvas.width = 128;
    canvas.height = 128;
    const context = canvas.getContext('2d');
    if (!context || image.width <= 0 || image.height <= 0) throw new Error('avatar_image_decode_failed');
    const side = Math.min(image.width, image.height);
    context.drawImage(image, (image.width - side) / 2, (image.height - side) / 2, side, side, 0, 0, 128, 128);
    const avatarUrl = canvas.toDataURL('image/png');
    if (!avatarUrl.startsWith('data:image/png;base64,') || avatarUrl.length > 512 * 1024) throw new Error('avatar_thumbnail_invalid');
    return avatarUrl;
  } finally {
    image.close();
  }
}
