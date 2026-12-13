import { isTest } from '@/constants/environment';
import { PageType } from '@/constants/pageTypes';
import { TIDGI_PROTOCOL_SCHEME } from '@/constants/protocol';
import type { IAgentBrowserService } from '@services/agentBrowser/interface';
import type { IAgentInstanceService } from '@services/agentInstance/interface';
import type { IAnalyticsService } from '@services/analytics/interface';
import { container } from '@services/container';
import { logger } from '@services/libs/log';
import { PreferenceSections } from '@services/preferences/interface';
import serviceIdentifier from '@services/serviceIdentifier';
import type { IWindowService } from '@services/windows/interface';
import { WindowNames } from '@services/windows/WindowProperties';
import type { IWorkspaceService } from '@services/workspaces/interface';
import type { IWorkspaceViewService } from '@services/workspacesView/interface';
import { app } from 'electron';
import { inject, injectable } from 'inversify';
import path from 'node:path';
import { BehaviorSubject } from 'rxjs';
import type { AgentConversationNavigation, IDeepLinkService } from './interface';
import { openExistingConversation } from './openConversation';

export function findTidGiProtocolUrl(commandLine: readonly string[]): string | undefined {
  return commandLine.find(argument => argument.startsWith(`${TIDGI_PROTOCOL_SCHEME}://`));
}

@injectable()
export class DeepLinkService implements IDeepLinkService {
  private pendingDeepLink: string | undefined;
  public readonly agentConversationNavigation$ = new BehaviorSubject<AgentConversationNavigation | undefined>(undefined);

  public consumeAgentConversationNavigation(): Promise<AgentConversationNavigation | undefined> {
    const target = this.agentConversationNavigation$.value;
    if (target) this.agentConversationNavigation$.next(undefined);
    return Promise.resolve(target);
  }

  constructor(
    @inject(serviceIdentifier.Workspace) private readonly workspaceService: IWorkspaceService,
  ) {}
  /**
   * Sanitize tiddler name to prevent injection attacks.
   * This escapes potentially dangerous characters while preserving readable content.
   * TiddlyWiki recommends avoiding: | [ ] { } in tiddler titles
   *
   * And in the place that use this (wikiOperations/executor/scripts/*.ts), we also use JSON.stringify to exclude "`".
   * @param tiddlerName The tiddler name to sanitize
   * @returns Sanitized tiddler name
   */
  private sanitizeTiddlerName(tiddlerName: string): string {
    let sanitized = tiddlerName;

    // Remove null bytes (these should never appear in valid text)
    sanitized = sanitized.replace(/\0/g, '');

    // Replace newlines and tabs with spaces to prevent breaking out of string context
    sanitized = sanitized.replace(/[\r\n\t]/g, ' ');

    // Neutralize HTML delimiters one character at a time so overlapping tags cannot survive.
    sanitized = sanitized.replace(/[<>]/g, character => character === '<' ? '\uFF1C' : '\uFF1E');

    // Trim whitespace
    sanitized = sanitized.trim();

    // Limit length to prevent DoS
    if (sanitized.length > 1000) {
      sanitized = sanitized.substring(0, 1000);
      logger.warn(`Tiddler name truncated to 1000 characters for security`, { original: tiddlerName.substring(0, 50), function: 'sanitizeTiddlerName' });
    }

    return sanitized;
  }

  /**
   * Handle link and open the workspace.
   * @param requestUrl like `tidgi://lxqsftvfppu_z4zbaadc0/#:Index` or `tidgi://lxqsftvfppu_z4zbaadc0/#%E6%96%B0%E6%9D%A1%E7%9B%AE`
   */
  public readonly openDeepLink: (requestUrl: string, fromPendingQueue?: boolean) => Promise<void> = async (requestUrl, fromPendingQueue = false) => {
    logger.info(`Receiving deep link`, { requestUrl, function: 'deepLinkHandler' });
    const analyticsService = container.get<IAnalyticsService>(serviceIdentifier.Analytics);
    try {
      // hostname is workspace id or name
      const { hostname, hash, pathname, searchParams } = new URL(requestUrl);

      // Handle tidgi://preferences/<sectionId> deep links (global preferences)
      if (hostname === 'preferences') {
        const sectionId = decodeURIComponent(pathname.replace(/^\//, '')) as PreferenceSections;
        const windowService = container.get<IWindowService>(serviceIdentifier.Window);
        if (Object.values(PreferenceSections).includes(sectionId)) {
          const providerId = searchParams.get('provider');
          const modelId = searchParams.get('model');
          const field = searchParams.get('field');
          const preferenceFocus = sectionId === PreferenceSections.externalAPI &&
              providerId !== null && isSafePreferenceIdentifier(providerId) && isProviderSettingField(field)
            ? {
              providerId,
              field,
              ...(modelId !== null && isSafePreferenceIdentifier(modelId) ? { modelId } : {}),
            }
            : undefined;
          logger.info(`Open preferences via deep link`, { sectionId, function: 'deepLinkHandler' });
          await windowService.open(WindowNames.preferences, {
            preferenceGotoTab: sectionId,
            ...(preferenceFocus ? { preferenceFocus } : {}),
          });
        } else {
          logger.info(`Open preferences window via deep link (no section)`, { function: 'deepLinkHandler' });
          await windowService.open(WindowNames.preferences);
        }
        void analyticsService.track('deep_link.opened', { resolvedWorkspace: false, fromPendingQueue });
        return;
      }
      // Handle tidgi://<workspaceId>/preferences/<sectionId> deep links (workspace settings)
      if (pathname.startsWith('/preferences/')) {
        const sectionId = decodeURIComponent(pathname.replace('/preferences/', ''));
        const workspace = await this.workspaceService.get(hostname);
        const windowService = container.get<IWindowService>(serviceIdentifier.Window);
        if (workspace !== undefined) {
          logger.info(`Open edit workspace via deep link`, { workspaceId: workspace.id, sectionId, function: 'deepLinkHandler' });
          await windowService.open(WindowNames.editWorkspace, { workspaceID: workspace.id, preferenceGotoTab: sectionId });
        } else {
          logger.warn(`Workspace not found for edit workspace deep link`, { hostname, function: 'deepLinkHandler' });
        }
        void analyticsService.track('deep_link.opened', { resolvedWorkspace: workspace !== undefined, fromPendingQueue });
        return;
      }
      let workspace = await this.workspaceService.get(hostname);
      if (workspace === undefined) {
        logger.info(`Workspace not found, try get by name`, { hostname, function: 'deepLinkHandler' });
        let workspaceName = hostname;
        // Host name can't use Chinese or it becomes `xn--1-376ap73a`, so use `w` host, and get workspace name from path
        if (hostname === 'w') {
          workspaceName = decodeURIComponent(pathname.split('/')[1] ?? '');
          logger.info(`Workspace name from w/`, { hostname, pathname, workspaceName, function: 'deepLinkHandler' });
        }
        workspace = await this.workspaceService.getByWikiName(workspaceName);
        if (workspace === undefined) {
          // Workspace doesn't exist yet, save for later processing
          logger.info(`Workspace not found, saving deep link for later`, { requestUrl, function: 'deepLinkHandler' });
          this.pendingDeepLink = requestUrl;
          return;
        }
      }

      if (workspace.pageType === PageType.agent && (searchParams.has('conversationId') || searchParams.has('agentId'))) {
        const conversationIds = [...searchParams.getAll('conversationId'), ...searchParams.getAll('agentId')];
        if (new Set(conversationIds).size !== 1) throw new Error('agent_conversation_ambiguous_id');
        const tabId = await openExistingConversation(
          conversationIds[0],
          container.get<IAgentInstanceService>(serviceIdentifier.AgentInstance),
          container.get<IAgentBrowserService>(serviceIdentifier.AgentBrowser),
        );
        // Retain explicit intent across the main/renderer boundary and cold renderer startup.
        this.agentConversationNavigation$.next({ conversationId: conversationIds[0], tabId });
      }

      if (workspace.pageType) {
        logger.info(`Open page workspace deep link`, { workspaceId: workspace.id, function: 'deepLinkHandler' });
        void analyticsService.track('deep_link.opened', {
          resolvedWorkspace: true,
          fromPendingQueue,
        });
        await container.get<IWorkspaceViewService>(serviceIdentifier.WorkspaceView).setActiveWorkspaceView(workspace.id);
        return;
      }

      const rawTiddlerName = hash.substring(1);
      if (rawTiddlerName.length === 0) {
        logger.info(`Open workspace deep link`, { workspaceId: workspace.id, function: 'deepLinkHandler' });
        void analyticsService.track('deep_link.opened', {
          resolvedWorkspace: true,
          fromPendingQueue,
        });
        await this.workspaceService.openWorkspaceTiddler(workspace);
        return;
      }

      const tiddlerTitle = decodeURIComponent(rawTiddlerName.startsWith(':') ? rawTiddlerName.slice(1) : rawTiddlerName);

      // Sanitize tiddler name to prevent injection attacks
      const tiddlerName = this.sanitizeTiddlerName(tiddlerTitle);

      // Validate that tiddler name is not empty after sanitization
      if (!tiddlerName || tiddlerName.length === 0) {
        logger.warn(`Invalid or empty tiddler name after sanitization`, { original: hash, function: 'deepLinkHandler' });
        return;
      }

      logger.info(`Open deep link`, { workspaceId: workspace.id, tiddlerName, function: 'deepLinkHandler' });
      void analyticsService.track('deep_link.opened', {
        resolvedWorkspace: true,
        fromPendingQueue,
      });
      await this.workspaceService.openWorkspaceTiddler(workspace, tiddlerName);
    } catch (error) {
      logger.error(`Invalid URL`, { requestUrl, error, function: 'deepLinkHandler' });
    }
  };

  /**
   * Process any pending deep link after workspaces are initialized
   */
  public async processPendingDeepLink(): Promise<void> {
    if (this.pendingDeepLink) {
      const url = this.pendingDeepLink;
      this.pendingDeepLink = undefined;
      logger.info(`Processing pending deep link`, { url, function: 'processPendingDeepLink' });
      await this.openDeepLink(url, true);
    }
  }

  public initializeDeepLink(protocol: string) {
    if (process.defaultApp) {
      if (process.argv.length >= 2) {
        app.setAsDefaultProtocolClient(protocol, process.execPath, [path.resolve(process.argv[1])]);
      }
    } else {
      app.setAsDefaultProtocolClient(protocol);
    }

    if (process.platform === 'darwin') {
      this.setupMacOSHandler();
    } else {
      this.setupWindowsLinuxHandler();
    }
  }

  private setupMacOSHandler(): void {
    app.on('open-url', (_event, url) => {
      _event.preventDefault();
      void this.openDeepLink(url);
    });
  }

  private setupWindowsLinuxHandler(): void {
    // The main test bootstrap deliberately bypasses the global Electron lock.
    // Do the same here so deep-link initialization cannot acquire that lock
    // later and interfere with another concurrently running E2E instance.
    const gotTheLock = isTest ? true : app.requestSingleInstanceLock();

    if (gotTheLock) {
      // Handle second instance (when app is already running)
      app.on('second-instance', (_event, commandLine) => {
        const url = findTidGiProtocolUrl(commandLine);
        if (url !== undefined) {
          void this.openDeepLink(url);
        }
      });

      // Handle first instance startup with URL parameter
      // On Windows/Linux, protocol URLs are passed as command line arguments
      if (process.argv.length >= 2) {
        // Find the protocol URL in command line arguments
        const protocolUrl = findTidGiProtocolUrl(process.argv);
        if (protocolUrl) {
          logger.info(`Processing initial deep link from command line`, { protocolUrl, function: 'setupWindowsLinuxHandler' });
          // Process after app is ready
          if (app.isReady()) {
            void this.openDeepLink(protocolUrl);
          } else {
            app.once('ready', () => {
              void this.openDeepLink(protocolUrl);
            });
          }
        }
      }
    } else {
      app.quit();
    }
  }
}

function isSafePreferenceIdentifier(value: string): boolean {
  return value.length > 0 && value.length <= 256 && !hasControlCharacters(value);
}

function hasControlCharacters(value: string): boolean {
  for (const character of value) {
    const codePoint = character.codePointAt(0)!;
    if (codePoint <= 0x1F || codePoint === 0x7F) return true;
  }
  return false;
}

function isProviderSettingField(value: string | null): value is 'apiKey' | 'baseUrl' | 'model' | 'apiMode' {
  return value === 'apiKey' || value === 'baseUrl' || value === 'model' || value === 'apiMode';
}
