import { After, DataTable, Given, Then, When } from '@cucumber/cucumber';
import type { IWorkspace } from '@services/workspaces/interface';
import { backOff } from 'exponential-backoff';
import fs from 'fs-extra';
import { isEqual, omit } from 'lodash';
import type { ProviderAccountConfig, ProviderAccountSettings } from 'memeloop';
import assert from 'node:assert/strict';
import path from 'path';
import type { ISettingFile } from '../../src/services/database/interface';
import { MockOpenAIServer } from '../supports/mockOpenAI';
import { bindMockWikiWorkspace, lastWikiSearch, wikiWorkspaceId } from '../supports/mockWiki';
import { getSettingsPath, getTestArtifactsPath } from '../supports/paths';
import { CUCUMBER_GLOBAL_TIMEOUT, PLAYWRIGHT_SHORT_TIMEOUT } from '../supports/timeouts';
import type { ApplicationWorld } from './application';

import { seedDesktopCapabilityConversations } from '../supports/desktopCapabilityFixture';

Given('isolated Desktop capability conversations exist', async function(this: ApplicationWorld) {
  await seedDesktopCapabilityConversations(this);
});

type MockRule = Parameters<MockOpenAIServer['addRules']>[0][number];

Then('there should be {int} open agent conversations', async function(this: ApplicationWorld, expected: number) {
  assert(this.currentWindow);
  await backOff(async () => {
    const agents = await this.currentWindow!.evaluate(async () => window.service.agentInstance.getAgents(1, 100, { closed: false }));
    assert.equal(agents.length, expected);
  }, { numOfAttempts: 20, startingDelay: 100, timeMultiple: 1, maxDelay: 100 });
});

Then('the stored edit draft for message {string} should be {string}', async function(this: ApplicationWorld, selector: string, expected: string) {
  assert(this.currentWindow);
  await backOff(async () => {
    const text = await this.currentWindow!.evaluate(async selector => {
      const messageId = document.querySelector(selector)?.getAttribute('data-memeloop-message-id');
      if (!messageId) throw new Error('Message identity is missing');
      const message = await window.service.agentInstance.getAgentMessage(messageId);
      if (!message) throw new Error('Stored message is missing');
      return (await window.service.agentInstance.loadConversationEditSource(message.conversationId, messageId)).draft?.text;
    }, selector);
    assert.equal(text, expected, 'Edit draft has not been persisted');
  }, { numOfAttempts: 30, startingDelay: 100, timeMultiple: 1, maxDelay: 100 });
});

Then('the last AI request should not contain {string}', function(this: ApplicationWorld, unexpected: string) {
  const request = this.mockOpenAIServer?.getLastRequest();
  assert(request, 'No model request received');
  assert(!JSON.stringify(request.messages).includes(unexpected), `Model context unexpectedly contains ${unexpected}`);
});

Given('the test model has catalog metadata:', async function(this: ApplicationWorld, metadata: string) {
  assert(this.currentWindow);
  const model = JSON.parse(metadata) as Record<string, unknown>;
  await this.currentWindow.evaluate(async modelMetadata => {
    const account = (await window.service.externalAPI.getProviderAccounts()).find(item => item.providerId === 'test-provider');
    if (!account) throw new Error('Test provider missing');
    await window.service.externalAPI.setProviderAccount({
      ...account,
      catalogProvider: {
        id: 'test-provider',
        name: 'Test provider',
        env: [],
        models: [{ id: 'test-model', name: 'test-model', attachment: false, reasoning: false, temperature: false, toolCall: true, ...modelMetadata }],
      },
    });
  }, model);
});

Then('the last AI request should have parameters:', async function(this: ApplicationWorld, table: DataTable) {
  await backOff(async () => {
    const request = this.mockOpenAIServer?.getLastRequest();
    assert(request, 'No model request received');
    for (const [field, expected] of table.raw()) {
      assert.deepEqual((request as unknown as Record<string, unknown>)[field], JSON.parse(expected), `Model request parameter ${field}`);
    }
  }, { numOfAttempts: 30, startingDelay: 100, maxDelay: 1000 });
});

function mockRulesFromTable(dataTable?: DataTable): MockRule[] {
  return (dataTable?.hashes() ?? []).map((row): MockRule => {
    const response = row.responseFile
      ? fs.readFileSync(path.resolve('features/fixtures', row.responseFile), 'utf8')
      : (row.response ?? '').trim();
    const rule: MockRule = {
      response,
      stream: row.stream?.trim().toLowerCase() === 'true',
      ...(row.embedding ? { embedding: generateSemanticEmbedding(row.embedding.trim()) } : {}),
      ...(row.toolName && {
        toolCall: {
          name: row.toolName.trim(),
          arguments: row.toolScriptFile
            ? { source: fs.readFileSync(path.resolve('features/fixtures', row.toolScriptFile), 'utf8') }
            : JSON.parse(row.toolArguments || '{}') as Record<string, unknown>,
        },
      }),
    };
    for (const key of ['delayMs', 'statusCode'] as const) {
      if (!row[key]) continue;
      const value = Number(row[key]);
      if (!Number.isInteger(value) || value < 0) throw new Error(`Invalid mock response ${key}: ${row[key]}`);
      rule[key] = value;
    }
    return rule;
  });
}

// Backoff configuration for retries
const BACKOFF_OPTIONS = {
  numOfAttempts: 10,
  startingDelay: 200,
  timeMultiple: 1.5,
};

/**
 * Generate deterministic embedding vector based on a semantic tag
 * This allows us to control similarity in tests without writing full 384-dim vectors
 *
 * Strategy:
 * - Similar tags (note1, note1-similar) -> similar vectors (high similarity)
 * - Different tags (note1, note2) -> different vectors (medium similarity)
 * - Unrelated tags (note1, unrelated) -> very different vectors (low similarity)
 */
function generateSemanticEmbedding(tag: string): number[] {
  const vector: number[] = [];

  // Parse tag to determine semantic relationship
  // Format: "note1", "note2", "query-note1", "unrelated"
  const baseTag = tag.replace(/-similar$/, '').replace(/^query-/, '');
  const isSimilar = tag.includes('-similar');
  const isQuery = tag.startsWith('query-');
  const isUnrelated = tag === 'unrelated';

  // Generate base vector from tag
  const seed = Array.from(baseTag).reduce((hash, char) => {
    return ((hash << 5) - hash) + char.charCodeAt(0);
  }, 0);

  for (let dimension = 0; dimension < 384; dimension++) {
    const x = Math.sin((seed + dimension) * 0.1) * 10000;
    let value = x - Math.floor(x);

    // Adjust vector based on semantic relationship
    if (isUnrelated) {
      // Completely different direction
      value = -value;
    } else if (isSimilar || isQuery) {
      // Very similar (>95% similarity) - add small noise
      value = value + (Math.sin(dimension * 0.01) * 0.05);
    }

    // Normalize to [-1, 1]
    vector.push(value * 2 - 1);
  }

  return vector;
}

// Helper function to start mock OpenAI server and update settings
async function startMockOpenAIServerAndUpdateSettings(
  world: ApplicationWorld,
  rules: MockRule[],
): Promise<void> {
  // Use dynamic port (0) to allow parallel test execution
  world.mockOpenAIServer = new MockOpenAIServer(0, rules);
  world.providerConfig = createProviderConfig();

  await world.mockOpenAIServer.start();

  // Update the canonical provider account with the actual mock server URL.
  world.providerConfig = {
    ...world.providerConfig,
    baseUrl: `${world.mockOpenAIServer.baseUrl}/v1`,
  };

  // Update the persisted canonical account with the correct base URL.
  const settingsPath = getSettingsPath(world);
  if (fs.existsSync(settingsPath)) {
    const settings = fs.readJsonSync(settingsPath) as ISettingFile;
    if (settings.aiSettings?.accounts[0]) {
      settings.aiSettings = {
        ...settings.aiSettings,
        accounts: [world.providerConfig, ...settings.aiSettings.accounts.slice(1)],
      };
      fs.writeJsonSync(settingsPath, settings, { spaces: 2 });
    }
  }
}

// Agent-specific Given steps

/**
 * Start mock OpenAI server without any rules.
 * Rules can be added later using "I add mock OpenAI responses" step.
 */
Given('I have started the mock OpenAI server without rules', function(this: ApplicationWorld, done: (error?: Error) => void) {
  startMockOpenAIServerAndUpdateSettings(this, [])
    .then(() => {
      done();
    })
    .catch((error: unknown) => {
      done(error as Error);
    });
});

/**
 * Start mock OpenAI server with predefined rules from dataTable.
 * This is the legacy method used when rules are known upfront.
 */
Given('I have started the mock OpenAI server', function(this: ApplicationWorld, dataTable: DataTable | undefined, done: (error?: Error) => void) {
  try {
    const rules = mockRulesFromTable(dataTable);
    startMockOpenAIServerAndUpdateSettings(this, rules)
      .then(() => {
        done();
      })
      .catch((error: unknown) => {
        done(error as Error);
      });
  } catch (error) {
    done(error as Error);
  }
});

/**
 * Add new responses to an already-running mock OpenAI server.
 * This allows scenarios to configure server responses after the application has started.
 */
Given('I add mock OpenAI responses:', async function(this: ApplicationWorld, dataTable: DataTable | undefined) {
  if (!this.mockOpenAIServer) {
    throw new Error('Mock OpenAI server is not running. Use "I have started the mock OpenAI server" first.');
  }

  const rules = mockRulesFromTable(dataTable);
  await bindMockWikiWorkspace(rules, () => wikiWorkspaceId(this, 'wiki'));
  this.mockOpenAIServer.addRules(rules);
});

// Mock OpenAI server cleanup - for scenarios using mock OpenAI
After({ tags: '@mockOpenAI' }, async function(this: ApplicationWorld) {
  // Stop mock OpenAI server with timeout protection
  if (this.mockOpenAIServer) {
    try {
      await Promise.race([
        this.mockOpenAIServer.stop(),
        new Promise<void>((resolve) => setTimeout(resolve, 2000)),
      ]);
    } catch {
      // Ignore errors during cleanup
    } finally {
      this.mockOpenAIServer = undefined;
    }
  }
});

// Only keep agent-specific steps that can't use generic ones

Then('I should see {int} messages in chat history', async function(this: ApplicationWorld, expectedCount: number) {
  const currentWindow = this.currentWindow || this.mainWindow;
  if (!currentWindow) {
    throw new Error('No current window is available');
  }

  const messageSelector = '[data-testid="message-bubble"]';

  await backOff(
    async () => {
      // Wait for at least one message to exist
      await currentWindow.waitForSelector(messageSelector, { timeout: CUCUMBER_GLOBAL_TIMEOUT });

      // Count current messages
      const messages = currentWindow.locator(messageSelector);
      const currentCount = await messages.count();

      if (currentCount === expectedCount) {
        return; // Success
      } else if (currentCount > expectedCount) {
        throw new Error(`Expected ${expectedCount} messages but found ${currentCount} (too many)`);
      } else {
        // Not enough messages yet, throw to trigger retry
        throw new Error(`Expected ${expectedCount} messages but found ${currentCount}`);
      }
    },
    BACKOFF_OPTIONS,
  ).catch(async (error: unknown) => {
    // Get final count for error message
    try {
      const finalCount = await currentWindow.locator(messageSelector).count();
      throw new Error(`Could not find expected ${expectedCount} messages. Found ${finalCount}. Error: ${(error as Error).message}`);
    } catch (rethrow) {
      if (rethrow instanceof Error && rethrow.message.startsWith('Could not find')) throw rethrow;
      throw new Error(`Could not find expected ${expectedCount} messages. Error: ${(error as Error).message}`);
    }
  });
});

Then('the last Wiki workspace list should contain only workspace IDs and titles', async function(this: ApplicationWorld) {
  const result = this.mockOpenAIServer?.getLastRequest()?.messages.filter(item => item.role === 'tool').at(-1);
  assert(result?.content, 'Missing Wiki workspace list');
  const main = await this.getWindow('main');
  assert(main, 'Main window not found');
  const workspaces = await main.evaluate(async () =>
    (await window.service.workspace.getWorkspacesAsList()).filter(item => 'wikiFolderLocation' in item).map(({ id, name }) => ({ workspaceId: id, title: name || id }))
  );
  assert(workspaces.length > 0, 'Expected a starter Wiki');
  assert.deepEqual(JSON.parse(result.content), { workspaces });
});

Then('the last Wiki filter result should include {string}', async function(this: ApplicationWorld, title: string) {
  const { items } = lastWikiSearch(this.mockOpenAIServer?.getLastRequest() ?? null, await wikiWorkspaceId(this, 'wiki'), 'filter');
  assert(items.some(item => item.title === title), `Missing Wiki result: ${title}`);
});

Then('the last Wiki write should have saved {string}', async function(this: ApplicationWorld, title: string) {
  const result = this.mockOpenAIServer?.getLastRequest()?.messages.filter(item => item.role === 'tool').at(-1);
  assert(result?.content, 'Missing Wiki write result');
  assert.deepEqual(JSON.parse(result.content), { workspaceId: await wikiWorkspaceId(this, 'wiki'), title, ok: true, saved: true });
});

Then('the last AI request tool message should contain {string}', function(this: ApplicationWorld, expectedText: string) {
  const request = this.mockOpenAIServer?.getLastRequest();
  if (!request) throw new Error('No AI request has been made yet');
  const toolMessages = request.messages.filter(message => message.role === 'tool');
  const lastToolMessage = toolMessages.at(-1);
  if (!lastToolMessage?.content?.includes(expectedText)) {
    throw new Error(`The next model request did not receive the expected real tool output. Received: ${lastToolMessage?.content?.slice(0, 500) ?? '(none)'}`);
  }
});

// Allow two independent 60 s process startup budgets plus tool persistence and cancellation.
Then('the background terminal script should return to the mock provider', { timeout: 180_000 }, async function(this: ApplicationWorld) {
  const server = this.mockOpenAIServer;
  assert(server, 'Mock provider is missing');
  const deadline = Date.now() + 165_000;
  while (server.getAllRequests().length < 2 && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  assert(server.getAllRequests().length >= 2, 'The script has not returned to the mock provider');
});

Then('the mock provider should have received one paired {string} result in exactly two requests', function(this: ApplicationWorld, name: string) {
  const requests = this.mockOpenAIServer?.getAllRequests();
  assert(requests, 'Mock provider is missing');
  assert.equal(requests.length, 2, 'Expected the initial request and one continuation only');
  const messages = requests[1].messages;
  const [call, result] = messages.slice(-2);
  assert.equal(call.role, 'assistant');
  assert.equal(call.tool_calls?.length, 1);
  const tool = call.tool_calls[0];
  assert.equal(tool.function.name, name);
  assert(tool.id, 'Expected a provider call ID');
  assert.equal(result.role, 'tool');
  assert.equal(result.tool_call_id, tool.id);
  assert.equal(messages.filter(message => message.role === 'tool').length, 1, 'Nested tools must stay inside the script');
});

Then('the last AI request should contain system prompt {string}', async function(this: ApplicationWorld, expectedPrompt: string) {
  if (!this.mockOpenAIServer) {
    throw new Error('Mock OpenAI server is not running');
  }

  let lastSystemPrompt = '';
  await backOff(
    async () => {
      const lastRequest = this.mockOpenAIServer!.getLastRequest();
      if (!lastRequest) {
        throw new Error('No AI request has been made yet');
      }

      const systemMessages = lastRequest.messages.filter(message => message.role === 'system');
      if (systemMessages.length === 0) {
        throw new Error('No system message found in the AI request');
      }

      lastSystemPrompt = systemMessages.map(message => message.content ?? '').join('\n');
      if (!lastSystemPrompt.includes(expectedPrompt)) {
        throw new Error(`System prompt does not contain expected text yet`);
      }
    },
    { numOfAttempts: 40, startingDelay: 250, timeMultiple: 1, maxDelay: 250, delayFirstAttempt: true },
  ).catch(() => {
    const requestPrompts = this.mockOpenAIServer!.getAllRequests().map((request, index) => {
      const content = request.messages
        .filter(message => message.role === 'system')
        .map(message => message.content ?? '')
        .join('\n');
      return `${index + 1}: ${content.slice(0, 300)}`;
    }).join('\n');
    throw new Error(`Expected system prompt to contain "${expectedPrompt}", but got: "${lastSystemPrompt}"\nAll request system prompts:\n${requestPrompts}`);
  });
});

Then('the last AI request system prompt should not contain {string}', async function(this: ApplicationWorld, unexpectedText: string) {
  if (!this.mockOpenAIServer) {
    throw new Error('Mock OpenAI server is not running');
  }

  const lastRequest = this.mockOpenAIServer.getLastRequest();
  if (!lastRequest) {
    throw new Error('No AI request has been made yet');
  }

  await fs.writeJson(getTestArtifactsPath(this, 'mock-provider-requests.json'), this.mockOpenAIServer.getAllRequests(), { spaces: 2 });

  const systemMessages = lastRequest.messages.filter(message => message.role === 'system');
  if (systemMessages.length === 0) {
    // No system message means it definitely doesn't contain the text
    return;
  }

  const systemPrompt = systemMessages.map(message => message.content ?? '').join('\n');
  if (systemPrompt.includes(unexpectedText)) {
    throw new Error(`Expected system prompt NOT to contain "${unexpectedText}", but it was found in: "${systemPrompt.substring(0, 300)}..."`);
  }
});

Then('the last AI request should have {int} messages', async function(this: ApplicationWorld, expectedCount: number) {
  if (!this.mockOpenAIServer) {
    throw new Error('Mock OpenAI server is not running');
  }

  const lastRequest = this.mockOpenAIServer.getLastRequest();
  if (!lastRequest) {
    throw new Error('No AI request has been made yet');
  }

  const actualCount = lastRequest.messages.length;
  if (actualCount !== expectedCount) {
    throw new Error(`Expected ${expectedCount} messages in the AI request, but got ${actualCount}`);
  }
});

Then('the last AI request user message should contain {string}', async function(this: ApplicationWorld, expectedText: string) {
  if (!this.mockOpenAIServer) {
    throw new Error('Mock OpenAI server is not running');
  }

  // Poll for the request to arrive — there can be a delay between pressing Enter
  // and the mock server actually receiving the HTTP request.
  const lastRequest = await backOff(
    async () => {
      const request = this.mockOpenAIServer!.getLastRequest();
      if (!request) throw new Error('No AI request has been made yet');
      return request;
    },
    { numOfAttempts: 40, startingDelay: 250, timeMultiple: 1, maxDelay: 250, delayFirstAttempt: true },
  );

  // Find the last user message in the request
  const userMessages = lastRequest.messages.filter(message => message.role === 'user');
  if (userMessages.length === 0) {
    throw new Error('No user message found in the AI request');
  }

  const lastUserMessage = userMessages[userMessages.length - 1];
  const content = lastUserMessage.content ?? '';

  const normalizedExpectedText = expectedText.replaceAll('\\n', '\n');
  const contentHasExpectedText = content.includes(expectedText) || content.includes(normalizedExpectedText);
  if (!contentHasExpectedText) {
    throw new Error(`Expected user message to contain "${expectedText}", but got: "${content}"`);
  }
});

Then('the last AI request user message should not contain {string}', async function(this: ApplicationWorld, unexpectedText: string) {
  if (!this.mockOpenAIServer) {
    throw new Error('Mock OpenAI server is not running');
  }

  const lastRequest = this.mockOpenAIServer.getLastRequest();
  if (!lastRequest) {
    throw new Error('No AI request has been made yet');
  }

  // Find the last user message in the request
  const userMessages = lastRequest.messages.filter(message => message.role === 'user');
  if (userMessages.length === 0) {
    throw new Error('No user message found in the AI request');
  }

  const lastUserMessage = userMessages[userMessages.length - 1];
  if (lastUserMessage.content && lastUserMessage.content.includes(unexpectedText)) {
    throw new Error(`Expected user message NOT to contain "${unexpectedText}", but it was found in: "${lastUserMessage.content.substring(0, 200)}..."`);
  }
});

// Factory function to create scenario-specific provider config
// Returns a new object each time to avoid state pollution between scenarios
const TEST_MODEL_IDS = {
  default: 'test-model',
  embedding: 'test-embedding-model',
  speech: 'test-speech-model',
  imageGeneration: 'test-image-model',
} as const;

function createProviderConfig(): ProviderAccountConfig {
  return {
    providerId: 'test-provider',
    providerType: 'openai-compatible',
    baseUrl: 'http://127.0.0.1:1/v1', // Replaced with the mock server's actual port before launch.
    models: [
      { modelId: TEST_MODEL_IDS.default, wireModelId: TEST_MODEL_IDS.default, apiMode: 'chat-completions' },
      { modelId: TEST_MODEL_IDS.embedding, wireModelId: TEST_MODEL_IDS.embedding, apiMode: 'chat-completions' },
      { modelId: TEST_MODEL_IDS.speech, wireModelId: TEST_MODEL_IDS.speech, apiMode: 'chat-completions' },
    ],
    enabled: true,
  };
}

function requireModelRoute(account: ProviderAccountConfig, modelId: string): void {
  if (!account.models.some(route => route.modelId === modelId)) {
    throw new Error(`Missing test model route ${modelId} in provider ${account.providerId}`);
  }
}

const desiredModelParameters = { temperature: 0.7, topP: 0.95 };

// Step to remove AI settings for testing config errors
Given('I remove test ai settings', function(this: ApplicationWorld) {
  const settingsPath = path.resolve(process.cwd(), 'test-artifacts', this.scenarioSlug, 'userData-test', 'settings', 'settings.json');
  if (fs.existsSync(settingsPath)) {
    const existing = fs.readJsonSync(settingsPath) as ISettingFile;
    // Remove aiSettings but keep other settings
    const { aiSettings: _removed, ...rest } = existing;
    fs.writeJsonSync(settingsPath, rest, { spaces: 2 });
  }
});

Given('I ensure test ai settings exists', async function(this: ApplicationWorld) {
  const settingsPath = path.resolve(process.cwd(), 'test-artifacts', this.scenarioSlug, 'userData-test', 'settings', 'settings.json');
  const providerName = 'test-provider';
  const requiredModelIds = [
    TEST_MODEL_IDS.default,
    TEST_MODEL_IDS.embedding,
    TEST_MODEL_IDS.speech,
    ...(!this.providerConfig ? [TEST_MODEL_IDS.imageGeneration] : []),
  ];
  const expectedAssignments = {
    default: TEST_MODEL_IDS.default,
    embedding: TEST_MODEL_IDS.embedding,
    speech: TEST_MODEL_IDS.speech,
    ...(!this.providerConfig ? { imageGeneration: TEST_MODEL_IDS.imageGeneration } : {}),
  } as const;

  // Settings writes are intentionally debounced. Poll the durable file until
  // the last accepted UI mutation is present; reading immediately after the
  // renderer changes would only test an intermediate snapshot.
  await backOff(async () => {
    const parsed = fs.readJsonSync(settingsPath) as ISettingFile;
    const actual = parsed.aiSettings;
    if (!actual) throw new Error('aiSettings not found in settings file');

    const testProvider = actual.accounts.find(account => account.providerId === providerName);
    if (!testProvider) {
      throw new Error(`test-provider not found in accounts: ${JSON.stringify(actual.accounts)}`);
    }

    // Mock-provider scenarios own one exact account fixture. UI configuration
    // scenarios build richer catalog metadata, so verify the configured
    // provider type and endpoint separately from that metadata.
    if (this.providerConfig && !isEqual(testProvider, this.providerConfig)) {
      throw new Error(
        `test-provider configuration mismatch: expected ${JSON.stringify(this.providerConfig)}, got ${JSON.stringify(testProvider)}`,
      );
    }
    if (
      !this.providerConfig &&
      (testProvider.providerType !== 'openai-compatible' ||
        testProvider.baseUrl !== 'http://127.0.0.1:15121/v1' ||
        testProvider.enabled === false)
    ) {
      throw new Error(`UI-configured test provider has unexpected connection settings: ${JSON.stringify(testProvider)}`);
    }

    for (const modelId of requiredModelIds) requireModelRoute(testProvider, modelId);
    for (const [assignment, modelId] of Object.entries(expectedAssignments)) {
      const actualAssignment = actual.modelAssignments[assignment as keyof typeof actual.modelAssignments];
      if (actualAssignment?.providerId !== providerName || actualAssignment.modelId !== modelId) {
        throw new Error(
          `${assignment} configuration mismatch: expected ${providerName}/${modelId}, got ${JSON.stringify(actualAssignment)}`,
        );
      }
    }
  }, {
    delayFirstAttempt: true,
    maxDelay: 100,
    numOfAttempts: Math.max(3, Math.ceil(PLAYWRIGHT_SHORT_TIMEOUT / 100)),
    startingDelay: 100,
    timeMultiple: 1,
  });
});

// Version without datatable for simple cases
Given('I add test ai settings', async function(this: ApplicationWorld) {
  const settingsPath = path.resolve(process.cwd(), 'test-artifacts', this.scenarioSlug, 'userData-test', 'settings', 'settings.json');
  let existing = {} as ISettingFile;
  if (fs.existsSync(settingsPath)) {
    existing = fs.readJsonSync(settingsPath) as ISettingFile;
  } else {
    fs.ensureDirSync(path.dirname(settingsPath));
  }

  // Initialize scenario-specific providerConfig if not set
  if (!this.providerConfig) {
    this.providerConfig = createProviderConfig();
  }
  const providerConfig = this.providerConfig;

  for (const modelId of [TEST_MODEL_IDS.default, TEST_MODEL_IDS.embedding, TEST_MODEL_IDS.speech]) {
    requireModelRoute(providerConfig, modelId);
  }

  const newAi: ProviderAccountSettings = {
    accounts: [providerConfig],
    modelAssignments: {
      default: {
        providerId: providerConfig.providerId,
        modelId: TEST_MODEL_IDS.default,
        parameters: desiredModelParameters,
      },
      embedding: {
        providerId: providerConfig.providerId,
        modelId: TEST_MODEL_IDS.embedding,
      },
      speech: {
        providerId: providerConfig.providerId,
        modelId: TEST_MODEL_IDS.speech,
      },
    },
  };

  const newPreferences = existing.preferences || {};

  fs.writeJsonSync(settingsPath, { ...existing, aiSettings: newAi, preferences: newPreferences }, { spaces: 2 });
});

// Version with datatable for advanced configuration
Given('I add test ai settings:', async function(this: ApplicationWorld, dataTable: DataTable) {
  const settingsPath = path.resolve(process.cwd(), 'test-artifacts', this.scenarioSlug, 'userData-test', 'settings', 'settings.json');
  let existing = {} as ISettingFile;
  if (fs.existsSync(settingsPath)) {
    existing = fs.readJsonSync(settingsPath) as ISettingFile;
  } else {
    fs.ensureDirSync(path.dirname(settingsPath));
  }

  // Initialize scenario-specific providerConfig if not set
  if (!this.providerConfig) {
    this.providerConfig = createProviderConfig();
  }
  const providerConfig = this.providerConfig;

  for (const modelId of [TEST_MODEL_IDS.default, TEST_MODEL_IDS.embedding, TEST_MODEL_IDS.speech]) {
    requireModelRoute(providerConfig, modelId);
  }

  // Parse options from data table
  let freeModel: string | undefined;
  let aiGenerateBackupTitle: boolean | undefined;
  let aiGenerateBackupTitleTimeout: number | undefined;

  if (dataTable && typeof dataTable.raw === 'function') {
    const rows = dataTable.raw();
    // Process all rows as key-value pairs (no header row)
    for (let index = 0; index < rows.length; index++) {
      const row = rows[index];
      const key = (row[0] ?? '').trim();
      const value = (row[1] ?? '').trim();

      if (key === 'freeModel') {
        // If value is 'true', enable freeModel using the same model as main model
        if (value === 'true') {
          freeModel = TEST_MODEL_IDS.default;
        }
      } else if (key === 'aiGenerateBackupTitle') {
        aiGenerateBackupTitle = value === 'true';
      } else if (key === 'aiGenerateBackupTitleTimeout') {
        aiGenerateBackupTitleTimeout = Number.parseInt(value, 10);
      }
    }
  }

  const newAi: ProviderAccountSettings = {
    accounts: [providerConfig],
    modelAssignments: {
      default: {
        providerId: providerConfig.providerId,
        modelId: TEST_MODEL_IDS.default,
        parameters: desiredModelParameters,
      },
      embedding: {
        providerId: providerConfig.providerId,
        modelId: TEST_MODEL_IDS.embedding,
      },
      speech: {
        providerId: providerConfig.providerId,
        modelId: TEST_MODEL_IDS.speech,
      },
      ...(freeModel
        ? {
          free: {
            providerId: providerConfig.providerId,
            modelId: freeModel,
          },
        }
        : {}),
    },
  };

  const newPreferences = {
    ...(existing.preferences || {}),
    ...(aiGenerateBackupTitle !== undefined ? { aiGenerateBackupTitle } : {}),
    ...(aiGenerateBackupTitleTimeout !== undefined ? { aiGenerateBackupTitleTimeout } : {}),
  };

  fs.writeJsonSync(settingsPath, { ...existing, aiSettings: newAi, preferences: newPreferences }, { spaces: 2 });
});

async function clearAISettings(scenarioRoot?: string) {
  const root = scenarioRoot || process.cwd();
  const settingsPath = path.resolve(root, 'userData-test', 'settings', 'settings.json');
  if (!(await fs.pathExists(settingsPath))) return;
  const parsed = await fs.readJson(settingsPath) as ISettingFile;
  const cleaned = omit(parsed, ['aiSettings']);
  await fs.writeJson(settingsPath, cleaned, { spaces: 2 });
}

// Step to send ask AI with selection IPC message
When('I send ask AI with selection message with text {string} and workspace {string}', async function(this: ApplicationWorld, selectionText: string, workspaceName: string) {
  const currentWindow = await this.getWindow('main');
  if (!currentWindow) {
    throw new Error('Main window not found');
  }

  // Get workspace ID from workspace name
  const workspaceId = await currentWindow.evaluate(async (name: string): Promise<string | undefined> => {
    // Use a narrow type view of window.service to avoid coupling to preload internals.
    const windowWithService = window as unknown as { service: { workspace: { getWorkspacesAsList: () => Promise<IWorkspace[]> } } };
    const workspaces = await windowWithService.service.workspace.getWorkspacesAsList();
    const workspace = workspaces.find((ws) => ws.name === name);
    return workspace?.id;
  }, workspaceName);

  if (!workspaceId) {
    throw new Error(`Workspace with name "${workspaceName}" not found`);
  }

  // Send IPC message to trigger "Talk with AI" through main process
  // Use app.evaluate to access Electron main process API
  if (!this.app) {
    throw new Error('Electron app not found');
  }

  if (!this.mockOpenAIServer) {
    throw new Error('Mock OpenAI server is not running');
  }

  const requestCountBeforeSend = this.mockOpenAIServer.getAllRequests().length;

  const sendResult = await this.app.evaluate(async ({ BrowserWindow }, { text, wsId }: { text: string; wsId: string }) => {
    // Find main window - the first window is always the main window in TidGi
    const allWindows = BrowserWindow.getAllWindows();
    const mainWindow = allWindows[0]; // Main window is always the first window created

    if (!mainWindow) {
      return { success: false, error: 'No windows found', windowCount: allWindows.length };
    }

    const data = {
      selectionText: text,
      wikiUrl: `tidgi://${wsId}`,
      workspaceId: wsId,
    };

    // Send IPC message to renderer
    mainWindow.webContents.send('ask-ai-with-selection', data);

    return { success: true };
  }, { text: selectionText, wsId: workspaceId });

  if (!sendResult.success) {
    throw new Error(`Failed to send IPC message: ${sendResult.error || 'Unknown error'}`);
  }

  // Wait for the observable result of the cross-process event instead of assuming
  // a fixed delay is long enough on every CI host.
  await backOff(
    async () => {
      const requestsAfterSend = this.mockOpenAIServer!.getAllRequests().slice(requestCountBeforeSend);
      const receivedSelection = requestsAfterSend.some(
        (request) =>
          request.messages.some(
            (message) => message.role === 'user' && message.content?.includes(selectionText),
          ),
      );
      if (!receivedSelection) {
        throw new Error('The Ask AI selection has not reached the mock provider yet');
      }
    },
    { numOfAttempts: 40, startingDelay: 250, timeMultiple: 1, maxDelay: 250, delayFirstAttempt: true },
  );
});

export { clearAISettings };
