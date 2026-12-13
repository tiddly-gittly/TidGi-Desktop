import { getTiddlerDeepLink } from '@/constants/urls';

export function resolveDesktopChatLink(href: string, workspaceId?: string): string | undefined {
  if (href.startsWith('#')) {
    const fragment = href.replace(/^#:?/, '');
    if (workspaceId && fragment) {
      try {
        return getTiddlerDeepLink(workspaceId, decodeURIComponent(fragment));
      } catch {
        return getTiddlerDeepLink(workspaceId, fragment);
      }
    }
    return;
  }
  const url = URL.parse(href);
  if (url && ['http:', 'https:', 'mailto:', 'tidgi:'].includes(url.protocol)) return url.href;
}

export function openDesktopChatLink(href: string): void {
  const opening = href.startsWith('tidgi://') ? window.service.deepLink.openDeepLink(href) : window.service.native.openURI(href);
  void opening.catch((error: unknown) => {
    void window.service.native.log('warn', 'Chat link could not open', { error });
  });
}
