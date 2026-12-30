import { app } from 'electron';
import { inject, injectable } from 'inversify';
import { nanoid } from 'nanoid';
import path from 'node:path';
import { BehaviorSubject } from 'rxjs';

import type { IAgentInstanceService } from '@services/agentInstance/interface';
import { isWikiModelProviderId, WikiModelProviderDirectory } from '@services/agentInstance/wikiExtensions/providersDirectory';
import { container } from '@services/container';
import type { IDatabaseService } from '@services/database/interface';
import { ExternalAPICallType, ExternalAPILogEntity, RequestMetadata, ResponseMetadata } from '@services/database/schema/externalAPILog';
import type { IDeviceNetworkService } from '@services/deviceNetwork/interface';
import { getLocalAuthStore } from '@services/libs/authFileStore';
import { logger } from '@services/libs/log';
import type { IPreferenceService } from '@services/preferences/interface';
import serviceIdentifier from '@services/serviceIdentifier';
import type { IWikiService } from '@services/wiki/interface';
import type { IWorkspaceService } from '@services/workspaces/interface';
import {
  applyProviderModelRouteDefaults,
  assertPortableLlmRequest,
  assertPortableLlmStreamPart,
  type ModelAssignments,
  type ModelCatalogManager,
  type ModelCatalogResolution,
  normalizeModelAssignments,
  normalizeProviderAccountConfig,
  normalizeProviderAccountSettings,
  type PortableLlmRequest,
  type PortableLlmStreamPart,
  type ProviderAccountConfig,
  type ProviderAccountSettings,
} from 'memeloop';
import { DataSource, Repository } from 'typeorm';
import { generateEmbeddingsFromProvider } from './callEmbeddingAPI';
import { generateImageFromProvider } from './callImageGenerationAPI';
import { resolveProviderModelRoute } from './callProviderAPI';
import { generateSpeechFromProvider } from './callSpeechAPI';
import { generateTranscriptionFromProvider } from './callTranscriptionsAPI';
import { extractErrorDetails } from './errorHandlers';
import type {
  AIEmbeddingResponse,
  AIImageGenerationResponse,
  AISpeechResponse,
  AITranscriptionResponse,
  IExternalAPIService,
  WikiModelProvider,
  WikiModelProviderBindingResult,
} from './interface';
import { modelOptionsForAssignment } from './modelAssignments';
import { discoverOfficialModelIds, mergeDiscoveredProviderRoutes } from './officialModels';
import { createDesktopModelCatalogManager } from './providerCatalog';
import { hasUsableProviderCredential, hasUsableProviderCredentialReference } from './providerCredentials';
import { desktopLlmProviderFactoryPort } from './providerFactory';

/**
 * Simplified request context
 */
interface AIRequestContext {
  requestId: string;
  controller: AbortController;
}

@injectable()
export class ExternalAPIService implements IExternalAPIService {
  @inject(serviceIdentifier.Preference)
  private readonly preferenceService!: IPreferenceService;

  @inject(serviceIdentifier.Database)
  private readonly databaseService!: IDatabaseService;

  private dataSource: DataSource | null = null;
  private apiLogRepository: Repository<ExternalAPILogEntity> | null = null;
  private initializationPromise: Promise<void> | null = null; // Prevent race condition in lazy initialization
  private activeRequests: Map<string, AbortController> = new Map();
  private settingsLoaded = false;
  private modelCatalogManager: ModelCatalogManager | undefined;
  private wikiBindingReview?: { conversationId: string; providerId: string; result: Promise<WikiModelProviderBindingResult> };

  private userSettings: ProviderAccountSettings = {
    accounts: [],
    modelAssignments: {},
  };

  // Observable to emit config changes - will be updated when settings are loaded
  public defaultConfig$ = new BehaviorSubject<ModelAssignments>(this.userSettings.modelAssignments);
  public providerAccounts$ = new BehaviorSubject<ProviderAccountConfig[]>([...this.userSettings.accounts]);

  /**
   * Initialize the external API service
   */
  public async initialize(): Promise<void> {
    // Load settings from database first
    this.ensureSettingsLoaded();

    /**
     * Initialize database connection for API logging
     */
    // Only initialize if debug logging is enabled
    const externalAPIDebug = await this.preferenceService.get('externalAPIDebug');
    if (!externalAPIDebug) return;
    // Get or initialize the external API database
    await this.databaseService.initializeDatabase('externalApi');
    this.dataSource = await this.databaseService.getDatabase('externalApi');
    this.apiLogRepository = this.dataSource.getRepository(ExternalAPILogEntity);
    logger.debug('External API logging initialized');
  }

  private loadSettingsFromDatabase(): void {
    const savedSettings = this.databaseService.getSetting('aiSettings');
    if (savedSettings !== undefined) {
      try {
        this.userSettings = normalizeProviderAccountSettings(savedSettings);
      } catch (error) {
        logger.warn('Ignoring invalid external API settings', error);
      }
    }
    this.settingsLoaded = true;

    // Update Observables with loaded settings
    this.defaultConfig$.next(this.userSettings.modelAssignments);
    this.providerAccounts$.next(this.getPublicProviderAccounts());
  }

  private ensureSettingsLoaded(): void {
    if (!this.settingsLoaded) {
      this.loadSettingsFromDatabase();
    }
  }

  private saveSettingsToDatabase(): void {
    this.databaseService.setSetting('aiSettings', this.userSettings);
    // Emit updated config and providers to subscribers
    this.defaultConfig$.next(this.userSettings.modelAssignments);
    this.providerAccounts$.next(this.getPublicProviderAccounts());
  }

  private getPublicProviderAccounts(): ProviderAccountConfig[] {
    return this.userSettings.accounts.filter(account => !isWikiModelProviderId(account.providerId));
  }

  private getRuntimeProviderAccount(providerId: string): [ProviderAccountConfig, string] | undefined {
    const stored = this.userSettings.accounts.find(account => account.providerId === providerId);
    if (!stored) return undefined;
    const apiKey = stored.secretRef === undefined ? '' : getLocalAuthStore().get(stored.secretRef) ?? '';
    return [stored, apiKey];
  }

  /**
   * React to configuration changes - implements form field linkage logic
   * Similar to Preference service's reactWhenPreferencesChanged pattern
   * This centralizes all auto-fill and field linkage logic in one place
   *
   * Called after any config update to handle:
   * 1. Auto-fill empty default model fields when new models are added
   * 2. Future: other field linkage rules
   */
  private reactToConfigChange(): void {
    const defaultConfig = normalizeModelAssignments(this.userSettings.modelAssignments);
    const accounts = this.userSettings.accounts;
    let configChanged = false;

    for (const key of ['default', 'embedding', 'speech', 'imageGeneration', 'transcriptions'] as const) {
      if (defaultConfig[key]) continue;
      const match = modelOptionsForAssignment(accounts, key)[0];
      if (!match) continue;
      const [account, route] = match;
      const selection = { providerId: account.providerId, modelId: route.modelId };
      defaultConfig[key] = selection;
      // Only seed the auxiliary model alongside the first text default.
      if (key === 'default') defaultConfig.free ??= selection;
      configChanged = true;
    }

    // Only save if we actually changed something
    if (configChanged) {
      this.userSettings = normalizeProviderAccountSettings({
        accounts,
        modelAssignments: normalizeModelAssignments(defaultConfig),
      });
      // Save without triggering reactToConfigChange again (use internal save)
      this.databaseService.setSetting('aiSettings', this.userSettings);
      this.defaultConfig$.next(this.userSettings.modelAssignments);
      this.providerAccounts$.next(this.getPublicProviderAccounts());
    }
  }

  /**
   * Log API request/response if debug mode is enabled
   */
  private async logAPICall(
    requestId: string,
    callType: ExternalAPICallType,
    // Skip frequent 'update' logs
    status: 'start' | 'done' | 'error' | 'cancel',
    options: {
      agentInstanceId?: string;
      requestMetadata?: RequestMetadata;
      requestPayload?: Record<string, unknown>;
      responseContent?: string;
      responseMetadata?: ResponseMetadata;
      errorDetail?: { name: string; code: string; providerId: string; message?: string };
    } = {},
  ): Promise<void> {
    try {
      // Check if debug logging is enabled
      const externalAPIDebug = await this.preferenceService.get('externalAPIDebug');
      if (!externalAPIDebug) return;

      // Ensure API logging is initialized (lazy initialization)
      if (!this.apiLogRepository) {
        // Reuse existing initialization promise to prevent race condition
        if (!this.initializationPromise) {
          this.initializationPromise = (async () => {
            try {
              await this.databaseService.initializeDatabase('externalApi');
              this.dataSource = await this.databaseService.getDatabase('externalApi');
              this.apiLogRepository = this.dataSource.getRepository(ExternalAPILogEntity);
              logger.debug('External API logging initialized (lazy)');
            } catch (error) {
              logger.warn('Failed to initialize API log repository', error);
              this.initializationPromise = null; // Reset on failure to allow retry
              throw error;
            }
          })();
        }
        await this.initializationPromise;
        // If repository is still null after initialization, return early
        if (!this.apiLogRepository) return;
      }

      // Try save; on UNIQUE race, fetch existing and merge, then save again
      const existing = await this.apiLogRepository.findOne({ where: { id: requestId } });
      const entity = this.apiLogRepository.create({
        id: requestId,
        callType,
        status,
        agentInstanceId: options.agentInstanceId ?? existing?.agentInstanceId,
        requestMetadata: options.requestMetadata ?? existing?.requestMetadata ?? {
          providerId: 'unknown',
          logicalModelId: 'unknown',
        },
        requestPayload: options.requestPayload ?? existing?.requestPayload,
        responseContent: options.responseContent ?? existing?.responseContent,
        responseMetadata: options.responseMetadata ?? existing?.responseMetadata,
        errorDetail: options.errorDetail ?? existing?.errorDetail,
      });
      try {
        await this.apiLogRepository.save(entity);
      } catch (error) {
        const message = String((error as Error).message || error);
        if (message.includes('UNIQUE') || message.includes('unique')) {
          const already = await this.apiLogRepository.findOne({ where: { id: requestId } });
          if (already) {
            // Merge fields and persist
            already.status = status;
            if (options.requestMetadata) already.requestMetadata = options.requestMetadata;
            if (options.requestPayload) already.requestPayload = options.requestPayload;
            if (options.responseContent !== undefined) already.responseContent = options.responseContent;
            if (options.responseMetadata) already.responseMetadata = options.responseMetadata;
            if (options.errorDetail) already.errorDetail = options.errorDetail;
            await this.apiLogRepository.save(already);
          } else {
            // Last resort: rethrow to warn handler
            throw error;
          }
        } else {
          throw error;
        }
      }
    } catch (error) {
      logger.warn(`Failed to log API call: ${error as Error}`);
      // Don't throw - logging failures shouldn't break main functionality
    }
  }

  async getProviderAccounts(): Promise<ProviderAccountConfig[]> {
    this.ensureSettingsLoaded();
    return this.getPublicProviderAccounts();
  }

  private wikiModelProviders(): WikiModelProviderDirectory {
    // Resolve lazily: AgentInstance itself depends on ExternalAPI.
    this.ensureSettingsLoaded();
    return new WikiModelProviderDirectory({
      instances: container.get<IAgentInstanceService>(serviceIdentifier.AgentInstance),
      localPeerId: async () => (await container.get<IDeviceNetworkService>(serviceIdentifier.DeviceNetwork).getLocalIdentity()).peerId,
      workspaces: container.get<IWorkspaceService>(serviceIdentifier.Workspace),
      wiki: container.get<IWikiService>(serviceIdentifier.Wiki),
      auth: getLocalAuthStore(),
      localAccounts: () => this.userSettings.accounts,
    });
  }

  async listWikiModelProviders(conversationId: string): Promise<WikiModelProvider[]> {
    try {
      return await this.wikiModelProviders().list(conversationId);
    } catch {
      // A stopped or unavailable Wiki must not break the ordinary account registry.
      return [];
    }
  }

  async setWikiModelProviderBinding(conversationId: string, providerId: string, localProviderId: string | null): Promise<void> {
    await this.wikiModelProviders().bind(conversationId, providerId, localProviderId);
  }

  async requestWikiModelProviderBinding(conversationId: string, providerId: string): Promise<WikiModelProviderBindingResult> {
    if (typeof providerId !== 'string' || !isWikiModelProviderId(providerId)) return 'unavailable';
    // Never stack permission dialogs or reuse a decision for a different request.
    const review = this.wikiBindingReview;
    if (review) return review.conversationId === conversationId && review.providerId === providerId ? review.result : 'unavailable';
    const result = this.wikiModelProviders().requestBinding(conversationId, providerId).catch(() => 'unavailable' as const);
    this.wikiBindingReview = { conversationId, providerId, result };
    try {
      return await result;
    } finally {
      this.wikiBindingReview = undefined;
    }
  }

  async getProviderApiKey(providerId: string): Promise<string> {
    this.ensureSettingsLoaded();
    return this.getRuntimeProviderAccount(providerId)?.[1] ?? '';
  }

  async setProviderApiKey(providerId: string, apiKey: string): Promise<void> {
    this.ensureSettingsLoaded();
    const accountIndex = this.userSettings.accounts.findIndex(account => account.providerId === providerId);
    if (accountIndex < 0) throw new Error(`Provider account not found: ${providerId}`);
    const account = this.userSettings.accounts[accountIndex];
    const trimmed = apiKey.trim();
    if (trimmed === '') {
      if (account.secretRef !== undefined) getLocalAuthStore().delete(account.secretRef);
      const updatedAccount = normalizeProviderAccountConfig({
        ...account,
        secretRef: undefined,
      });
      this.userSettings = normalizeProviderAccountSettings({
        accounts: replaceAt(this.userSettings.accounts, accountIndex, updatedAccount),
        modelAssignments: this.userSettings.modelAssignments,
      });
    } else {
      const secretReference = providerCredentialReference(providerId);
      getLocalAuthStore().set(secretReference, trimmed);
      const updatedAccount = normalizeProviderAccountConfig({
        ...account,
        secretRef: secretReference,
      });
      this.userSettings = normalizeProviderAccountSettings({
        accounts: replaceAt(this.userSettings.accounts, accountIndex, updatedAccount),
        modelAssignments: this.userSettings.modelAssignments,
      });
    }
    this.userSettings = normalizeProviderAccountSettings({
      accounts: this.userSettings.accounts,
      modelAssignments: retainValidModelAssignments(
        this.userSettings.accounts,
        this.userSettings.modelAssignments,
      ),
    });
    this.saveSettingsToDatabase();
    this.reactToConfigChange();
  }

  async getProviderCatalog(refresh = false): Promise<ModelCatalogResolution> {
    this.modelCatalogManager ??= createDesktopModelCatalogManager({
      cachePath: path.join(app.getPath('userData'), 'model-catalog.v1.json'),
    });
    return refresh
      ? this.modelCatalogManager.refresh()
      : this.modelCatalogManager.resolve();
  }

  async refreshProviderAccountModels(providerId: string): Promise<ProviderAccountConfig> {
    this.ensureSettingsLoaded();
    const accountIndex = this.userSettings.accounts.findIndex(candidate => candidate.providerId === providerId);
    if (accountIndex < 0) throw new Error(`Provider account not found: ${providerId}`);
    const account = this.userSettings.accounts[accountIndex];
    const apiKey = this.getRuntimeProviderAccount(providerId)?.[1] ?? '';
    const discoveredIds = await discoverOfficialModelIds(account, apiKey);
    const resolution = await this.getProviderCatalog(false);
    const catalogProvider = resolution.catalog.providers.find(candidate => candidate.id === providerId) ??
      account.catalogProvider;
    const updated = mergeDiscoveredProviderRoutes(account, discoveredIds, catalogProvider);
    this.userSettings = normalizeProviderAccountSettings({
      accounts: replaceAt(this.userSettings.accounts, accountIndex, updated),
      modelAssignments: this.userSettings.modelAssignments,
    });
    this.saveSettingsToDatabase();
    this.reactToConfigChange();
    return updated;
  }

  async getAIConfig(): Promise<ModelAssignments> {
    this.ensureSettingsLoaded();
    return this.userSettings.modelAssignments;
  }

  async isAIAvailable(): Promise<boolean> {
    try {
      const aiConfig = await this.getAIConfig();
      // Check if free model and provider are configured
      if (!aiConfig?.free?.modelId || !aiConfig?.free?.providerId) {
        return false;
      }

      // Check if the provider has API key configured
      const runtimeAccount = this.getRuntimeProviderAccount(aiConfig.free.providerId);
      if (!runtimeAccount) {
        return false;
      }
      const [account, apiKey] = runtimeAccount;
      if (
        account.enabled === false ||
        !account.models.some(route => route.modelId === aiConfig.free?.modelId)
      ) {
        return false;
      }

      return hasUsableProviderCredential(account, apiKey);
    } catch {
      return false;
    }
  }

  /**
   * Get provider configuration by provider name
   */
  private async getProviderAccount(providerId: string): Promise<[ProviderAccountConfig, string] | undefined> {
    this.ensureSettingsLoaded();
    return this.getRuntimeProviderAccount(providerId);
  }

  async setProviderAccount(account: ProviderAccountConfig): Promise<void> {
    if (isWikiModelProviderId(account.providerId)) throw new Error('wiki_provider_reserved_id');
    this.ensureSettingsLoaded();
    const index = this.userSettings.accounts.findIndex(candidate => candidate.providerId === account.providerId);
    const existing = index < 0 ? undefined : this.userSettings.accounts[index];
    // Credentials are managed exclusively by setProviderApiKey. Preserve an
    // existing opaque reference during edits, and never accept a renderer
    // supplied reference for a new account.
    const { secretRef: _ignoredSecretReference, ...withoutSecretReference } = account;
    const normalized = normalizeProviderAccountConfig({
      ...withoutSecretReference,
      ...(existing?.secretRef === undefined ? {} : { secretRef: existing.secretRef }),
    });
    const accounts = index >= 0
      ? replaceAt(this.userSettings.accounts, index, normalized)
      : [...this.userSettings.accounts, normalized];
    this.userSettings = normalizeProviderAccountSettings({
      accounts,
      modelAssignments: retainValidModelAssignments(
        accounts,
        this.userSettings.modelAssignments,
      ),
    });
    this.saveSettingsToDatabase();
    this.reactToConfigChange();
  }

  async deleteProviderAccount(providerId: string): Promise<void> {
    this.ensureSettingsLoaded();
    const index = this.userSettings.accounts.findIndex(account => account.providerId === providerId);
    if (index !== -1) {
      const deletedAccount = this.userSettings.accounts[index];
      const accounts = this.userSettings.accounts.filter(account => account.providerId !== providerId);
      if (deletedAccount.secretRef !== undefined) getLocalAuthStore().delete(deletedAccount.secretRef);
      this.userSettings = normalizeProviderAccountSettings({
        accounts,
        modelAssignments: retainValidModelAssignments(
          accounts,
          this.userSettings.modelAssignments,
        ),
      });
      this.saveSettingsToDatabase();
    }
  }

  async updateDefaultAIConfig(config: ModelAssignments): Promise<void> {
    this.ensureSettingsLoaded();
    const normalized = normalizeProviderAccountSettings({
      accounts: this.userSettings.accounts,
      modelAssignments: config,
    });
    this.userSettings = normalizeProviderAccountSettings({
      accounts: this.userSettings.accounts,
      modelAssignments: retainValidModelAssignments(
        this.userSettings.accounts,
        normalized.modelAssignments,
      ),
    });
    this.saveSettingsToDatabase();
  }

  async deleteFieldFromDefaultAIConfig(field: keyof ModelAssignments): Promise<void> {
    this.ensureSettingsLoaded();
    const modelAssignments = normalizeModelAssignments(this.userSettings.modelAssignments);
    delete modelAssignments[field];
    this.userSettings = normalizeProviderAccountSettings({
      accounts: this.userSettings.accounts,
      modelAssignments,
    });
    this.saveSettingsToDatabase();
  }

  /**
   * Prepare a new AI request with minimal initialization
   */
  private prepareAIRequest(): AIRequestContext {
    const requestId = nanoid();
    const controller = new AbortController();
    this.activeRequests.set(requestId, controller);
    return { requestId, controller };
  }

  /**
   * Clean up resources for an AI request
   */
  private cleanupAIRequest(requestId: string): void {
    this.activeRequests.delete(requestId);
  }

  async *generatePortableLlm(
    request: PortableLlmRequest,
    options?: {
      agentInstanceId?: string;
      awaitLogs?: boolean;
      omitLogs?: boolean;
      requestTimeoutMs?: number;
      wikiExecutorPeerId?: string;
      verifyWikiPeer?: (signal: AbortSignal) => Promise<void>;
    },
  ): AsyncGenerator<PortableLlmStreamPart, void, unknown> {
    assertPortableLlmRequest(request);
    const { requestId, controller } = this.prepareAIRequest();
    let signal: AbortSignal | undefined;
    let responseText = '';
    let loggingStarted = false;
    try {
      const timeoutSignal = options?.requestTimeoutMs && options.requestTimeoutMs > 0
        ? AbortSignal.timeout(options.requestTimeoutMs)
        : undefined;
      signal = AbortSignal.any(
        [request.signal, controller.signal, timeoutSignal]
          .filter((candidate): candidate is AbortSignal => candidate !== undefined),
      );
      const wikiProvider = isWikiModelProviderId(request.providerId);
      if (wikiProvider && (!request.conversationId || options?.agentInstanceId !== request.conversationId)) {
        throw new Error('wiki_provider_conversation_required');
      }
      const grant = wikiProvider
        ? await this.wikiModelProviders().resolve(request, signal, options?.wikiExecutorPeerId, options?.verifyWikiPeer)
        : undefined;
      const runtimeAccount = wikiProvider
        ? grant && [grant.account, grant.apiKey] as const
        : await this.getProviderAccount(request.providerId);
      if (!runtimeAccount) throw new Error(`Provider account not found: ${request.providerId}`);
      const [account, apiKey] = runtimeAccount;
      const route = resolveProviderModelRoute(account, request.logicalModelId);
      if (route.wireModelId !== request.wireModelId) {
        throw new Error(`Model route not found: ${request.providerId}/${request.logicalModelId}`);
      }
      if (route.apiMode !== request.apiMode) {
        throw new Error(`Model API mode mismatch: ${request.providerId}/${request.logicalModelId}`);
      }

      const loggedRequest = {
        providerId: request.providerId,
        logicalModelId: request.logicalModelId,
        wireModelId: request.wireModelId,
        apiMode: request.apiMode,
        messageCount: request.messages.length,
      };
      const omitLogs = wikiProvider || options?.omitLogs;
      const logStart = omitLogs ? undefined : this.logAPICall(requestId, 'streaming', 'start', {
        agentInstanceId: options?.agentInstanceId,
        requestMetadata: {
          providerId: request.providerId,
          logicalModelId: request.logicalModelId,
          wireModelId: request.wireModelId,
          messageCount: request.messages.length,
        },
        requestPayload: loggedRequest,
      });
      loggingStarted = !omitLogs;
      if (options?.awaitLogs) await logStart;
      else void logStart;

      signal.throwIfAborted();
      const provider = await desktopLlmProviderFactoryPort.createFromAccountRoute({ account, route, apiKey });
      const prepared = applyProviderModelRouteDefaults(route, { ...request, signal });
      await grant?.verify();
      if (grant?.transform) {
        const messages = await grant.transform({ phase: 'request', modelId: route.modelId, messages: prepared.messages });
        const updated = { ...prepared, messages };
        assertPortableLlmRequest(updated);
        prepared.messages = updated.messages;
      }
      signal.throwIfAborted();
      const result = await provider.chat(prepared);
      if (!isPortableStream(result)) {
        throw new TypeError('Desktop provider returned a non-portable LLM stream');
      }
      for await (const part of result) {
        signal.throwIfAborted();
        assertPortableLlmStreamPart(part);
        await grant?.verify();
        if (grant?.transform && part.type === 'text-delta') {
          const text = await grant.transform({ phase: 'response', modelId: route.modelId, text: part.text });
          const updated = { ...part, text };
          assertPortableLlmStreamPart(updated);
          yield updated;
          continue;
        }
        if (loggingStarted && part.type === 'text-delta') responseText += part.text;
        yield part;
      }
      if (!loggingStarted) return;
      const logDone = this.logAPICall(requestId, 'streaming', 'done', {
        responseContent: responseText,
      });
      if (options?.awaitLogs) await logDone;
      else void logDone;
    } catch (error) {
      if (!loggingStarted) throw error;
      const detail = extractErrorDetails(error, request.providerId);
      const logError = this.logAPICall(requestId, 'streaming', signal?.aborted ? 'cancel' : 'error', {
        errorDetail: detail,
        responseContent: responseText,
      });
      if (options?.awaitLogs) await logError;
      else void logError;
      throw error;
    } finally {
      if (!controller.signal.aborted) controller.abort();
      this.cleanupAIRequest(requestId);
    }
  }

  async cancelAIRequest(requestId: string): Promise<void> {
    const controller = this.activeRequests.get(requestId);
    if (controller) {
      controller.abort();
      this.activeRequests.delete(requestId);
    }
  }

  async generateEmbeddings(
    inputs: string[],
    config: ModelAssignments,
    options?: {
      dimensions?: number;
      encoding_format?: 'float' | 'base64';
    },
  ): Promise<AIEmbeddingResponse> {
    // Prepare request context
    const { requestId, controller } = this.prepareAIRequest();
    let modelConfig: { providerId: string; modelId: string } | undefined;
    try {
      // Get embedding model configuration, fallback to default
      modelConfig = config?.embedding ?? config?.default;
      if (!modelConfig?.providerId || !modelConfig?.modelId) {
        return {
          requestId,
          embeddings: [],
          logicalModelId: 'unknown',
          object: 'error',
          status: 'error',
          errorDetail: {
            name: 'MissingConfigError',
            code: 'NO_EMBEDDING_MODEL',
            providerId: 'unknown',
          },
        };
      }

      logger.debug(`[${requestId}] Starting generateEmbeddings with config`, { inputCount: inputs.length });

      // Get provider configuration
      const runtimeAccount = await this.getProviderAccount(modelConfig.providerId);
      if (!runtimeAccount) {
        return {
          requestId,
          embeddings: [],
          logicalModelId: modelConfig.modelId,
          object: 'error',
          status: 'error',
          errorDetail: {
            name: 'MissingProviderError',
            code: 'PROVIDER_NOT_FOUND',
            providerId: modelConfig.providerId,
          },
        };
      }
      const [account, apiKey] = runtimeAccount;

      // Generate embeddings
      const result = await generateEmbeddingsFromProvider(
        inputs,
        config,
        controller.signal,
        account,
        apiKey,
        options,
      );

      return result;
    } catch (error) {
      // Handle errors and categorize them
      const errorDetail = extractErrorDetails(error, modelConfig?.providerId ?? 'unknown');

      return {
        requestId,
        embeddings: [],
        logicalModelId: modelConfig?.modelId ?? 'unknown',
        object: 'error',
        status: 'error',
        errorDetail,
      };
    } finally {
      if (!controller.signal.aborted) controller.abort();
      this.cleanupAIRequest(requestId);
    }
  }

  async generateSpeech(
    input: string,
    config: ModelAssignments,
    options?: {
      responseFormat?: string;
      sampleRate?: number;
      speed?: number;
      gain?: number;
      voice?: string;
      stream?: boolean;
      maxOutputTokens?: number;
    },
  ): Promise<AISpeechResponse> {
    // Prepare request context
    const { requestId, controller } = this.prepareAIRequest();
    let modelConfig: { providerId: string; modelId: string } | undefined;
    try {
      // Get speech model configuration, fallback to default
      modelConfig = config?.speech ?? config?.default;
      if (!modelConfig?.providerId || !modelConfig?.modelId) {
        return {
          requestId,
          audio: new ArrayBuffer(0),
          format: 'mp3',
          logicalModelId: 'unknown',
          status: 'error',
          errorDetail: {
            name: 'MissingConfigError',
            code: 'NO_SPEECH_MODEL',
            providerId: 'unknown',
          },
        };
      }

      logger.debug(`[${requestId}] Starting generateSpeech with config`, { inputLength: input.length });

      // Get provider configuration
      const runtimeAccount = await this.getProviderAccount(modelConfig.providerId);
      if (!runtimeAccount) {
        return {
          requestId,
          audio: new ArrayBuffer(0),
          format: 'mp3',
          logicalModelId: modelConfig.modelId,
          status: 'error',
          errorDetail: {
            name: 'MissingProviderError',
            code: 'PROVIDER_NOT_FOUND',
            providerId: modelConfig.providerId,
          },
        };
      }
      const [account, apiKey] = runtimeAccount;

      // Generate speech
      const result = await generateSpeechFromProvider(
        input,
        config,
        controller.signal,
        account,
        apiKey,
        options,
      );

      return result;
    } catch (error) {
      // Handle errors and categorize them
      const errorDetail = extractErrorDetails(error, modelConfig?.providerId ?? 'unknown');

      return {
        requestId,
        audio: new ArrayBuffer(0),
        format: 'mp3',
        logicalModelId: modelConfig?.modelId ?? 'unknown',
        status: 'error',
        errorDetail,
      };
    } finally {
      if (!controller.signal.aborted) controller.abort();
      this.cleanupAIRequest(requestId);
    }
  }

  async generateTranscription(
    audioFile: File | Blob,
    config: ModelAssignments,
    options?: {
      language?: string;
      responseFormat?: string;
      temperature?: number;
      prompt?: string;
    },
  ): Promise<AITranscriptionResponse> {
    // Prepare request context
    const { requestId, controller } = this.prepareAIRequest();
    let modelConfig: { providerId: string; modelId: string } | undefined;
    try {
      // Get transcriptions model configuration, fallback to default
      modelConfig = config?.transcriptions ?? config?.default;
      if (!modelConfig?.providerId || !modelConfig?.modelId) {
        return {
          requestId,
          text: '',
          logicalModelId: 'unknown',
          status: 'error',
          errorDetail: {
            name: 'MissingConfigError',
            code: 'NO_TRANSCRIPTIONS_MODEL',
            providerId: 'unknown',
          },
        };
      }

      logger.debug(`[${requestId}] Starting generateTranscription with config`);

      // Get provider configuration
      const runtimeAccount = await this.getProviderAccount(modelConfig.providerId);
      if (!runtimeAccount) {
        return {
          requestId,
          text: '',
          logicalModelId: modelConfig.modelId,
          status: 'error',
          errorDetail: {
            name: 'MissingProviderError',
            code: 'PROVIDER_NOT_FOUND',
            providerId: modelConfig.providerId,
          },
        };
      }
      const [account, apiKey] = runtimeAccount;

      // Generate transcription
      const result = await generateTranscriptionFromProvider(
        audioFile,
        config,
        controller.signal,
        account,
        apiKey,
        options,
      );

      return result;
    } catch (error) {
      // Handle errors and categorize them
      const errorDetail = extractErrorDetails(error, modelConfig?.providerId ?? 'unknown');

      return {
        requestId,
        text: '',
        logicalModelId: modelConfig?.modelId ?? 'unknown',
        status: 'error',
        errorDetail,
      };
    } finally {
      if (!controller.signal.aborted) controller.abort();
      this.cleanupAIRequest(requestId);
    }
  }

  async generateImage(
    prompt: string,
    config: ModelAssignments,
    options?: import('./interface').AIImageGenerationOptions,
    signal?: AbortSignal,
  ): Promise<AIImageGenerationResponse> {
    // Prepare request context
    const { requestId, controller } = this.prepareAIRequest();
    let modelConfig: { providerId: string; modelId: string } | undefined;
    try {
      // Image generation requires an explicit image assignment.
      modelConfig = config?.imageGeneration;
      if (!modelConfig?.providerId || !modelConfig?.modelId) {
        return {
          requestId,
          images: [],
          logicalModelId: 'unknown',
          status: 'error',
          errorDetail: {
            name: 'MissingConfigError',
            code: 'NO_IMAGE_GENERATION_MODEL',
            providerId: 'unknown',
          },
        };
      }

      logger.debug(`[${requestId}] Starting generateImage with config`, { promptLength: prompt.length });

      // Get provider configuration
      const runtimeAccount = await this.getProviderAccount(modelConfig.providerId);
      if (!runtimeAccount) {
        return {
          requestId,
          images: [],
          logicalModelId: modelConfig.modelId,
          status: 'error',
          errorDetail: {
            name: 'MissingProviderError',
            code: 'PROVIDER_NOT_FOUND',
            providerId: modelConfig.providerId,
          },
        };
      }
      const [account, apiKey] = runtimeAccount;

      // Generate image
      const result = await generateImageFromProvider(
        prompt,
        config,
        signal ? AbortSignal.any([controller.signal, signal]) : controller.signal,
        account,
        apiKey,
        options,
      );

      return result;
    } catch (error) {
      signal?.throwIfAborted();
      // Handle errors and categorize them
      const errorDetail = extractErrorDetails(error, modelConfig?.providerId ?? 'unknown');

      return {
        requestId,
        images: [],
        logicalModelId: modelConfig?.modelId ?? 'unknown',
        status: 'error',
        errorDetail,
      };
    } finally {
      if (!controller.signal.aborted) controller.abort();
      this.cleanupAIRequest(requestId);
    }
  }

  /**
   * Get API call logs for debugging purposes
   */
  async getAPILogs(agentInstanceId?: string, limit = 100, offset = 0): Promise<ExternalAPILogEntity[]> {
    try {
      // Check if debug logging is enabled
      const externalAPIDebug = await this.preferenceService.get('externalAPIDebug');
      if (!externalAPIDebug) {
        logger.warn('External API debug logging is disabled, returning empty results');
        return [];
      }

      // Ensure API logging is initialized. If not initialized yet, return empty results and warn.
      if (!this.apiLogRepository) {
        logger.warn('API log repository not initialized; returning empty log results');
        return [];
      }

      // Build query
      const queryBuilder = this.apiLogRepository
        .createQueryBuilder('log')
        .orderBy('log.createdAt', 'DESC')
        .limit(limit)
        .offset(offset);

      // Filter by agent instance ID if provided
      if (agentInstanceId) {
        queryBuilder.where('log.agentInstanceId = :agentInstanceId', { agentInstanceId });
      }

      // Only return streaming and immediate calls (not embedding)
      queryBuilder.andWhere('log.callType IN (:...callTypes)', {
        callTypes: ['streaming', 'immediate'],
      });

      const logs = await queryBuilder.getMany();
      return logs;
    } catch (error) {
      logger.error(`Failed to get API logs: ${error as Error}`);
      return [];
    }
  }
}

function isPortableStream(value: unknown): value is AsyncIterable<PortableLlmStreamPart> {
  return value !== null && typeof value === 'object' &&
    typeof (value as AsyncIterable<unknown>)[Symbol.asyncIterator] === 'function';
}

function providerCredentialReference(providerId: string): string {
  return `ai-provider/${providerId}`;
}

function replaceAt<T>(values: readonly T[], index: number, value: T): T[] {
  return values.map((current, currentIndex) => currentIndex === index ? value : current);
}

function retainValidModelAssignments(
  accounts: readonly ProviderAccountConfig[],
  assignments: ModelAssignments,
): ModelAssignments {
  const normalized = normalizeModelAssignments(assignments);
  const retained: ModelAssignments = {};
  for (
    const [purpose, selection] of Object.entries(normalized) as Array<[
      keyof ModelAssignments,
      NonNullable<ModelAssignments[keyof ModelAssignments]>,
    ]>
  ) {
    if (selection.ownerPeerId) {
      retained[purpose] = selection;
      continue;
    }
    const account = accounts.find(candidate => candidate.providerId === selection.providerId);
    const hasRoute = account?.models.some(route => route.modelId === selection.modelId) === true;
    const hasCredential = account !== undefined && hasUsableProviderCredentialReference(account);
    if (account?.enabled !== false && hasRoute && hasCredential) {
      retained[purpose] = selection;
    }
  }
  return normalizeModelAssignments(retained);
}
