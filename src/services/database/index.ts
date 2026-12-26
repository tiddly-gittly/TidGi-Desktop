import type { Database } from 'better-sqlite3';
import settings from 'electron-settings';
import fs from 'fs-extra';
import { injectable } from 'inversify';
import { debounce } from 'lodash';
import path from 'path';
import * as rotateFs from 'rotating-file-stream';
import * as sqliteVec from 'sqlite-vec';
import { DataSource } from 'typeorm';

import { CACHE_DATABASE_FOLDER } from '@/constants/appPaths';
import { MEME_LOOP_DATABASE_KEY } from '@/constants/database';
import { isTest } from '@/constants/environment';
import { DEBOUNCE_SAVE_SETTING_BACKUP_FILE, DEBOUNCE_SAVE_SETTING_FILE } from '@/constants/parameters';
import { SQLITE_BINARY_PATH } from '@/constants/paths';
import { logger } from '@services/libs/log';
import { BaseDataSourceOptions } from 'typeorm/data-source/BaseDataSourceOptions.js';
import { ensureSettingFolderExist, fixSettingFileWhenError, readTidgiConfig } from './configSetting';
import type { DatabaseInitOptions, IDatabaseService, ISettingFile } from './interface';
import { initializePersonaDatabase } from './personaSchema';
import { AgentDefinitionEntity, AgentInstanceEntity, AgentInstanceMessageEntity, ScheduledTaskEntity } from './schema/agent';
import { AgentBrowserTabEntity } from './schema/agentBrowser';
import { AgentGoalEntity } from './schema/agentGoal';
import { ConversationBranchEntity, ConversationEditDraftEntity, ConversationForkEntity, ConversationWorkspaceChoiceEntity } from './schema/conversationEditing';
import {
  AgentLoopCheckpointEntity,
  AgentLoopCheckpointExecutionLeaseEntity,
  AgentRunExecutionLeaseEntity,
  AgentRunStateEntity,
  ConversationAttachmentReferenceEntity,
  ConversationEventEntity,
  ConversationEventSequenceEntity,
  ConversationListStateEntity,
  ConversationMessageDetailEntity,
  ConversationMetadataFieldEntity,
  ConversationTimelineEntryEntity,
  ConversationTimelineRankCheckpointEntity,
  ConversationTimelineStateEntity,
  ConversationTurnTombstoneEntity,
} from './schema/conversationEvent';
import { ExternalAPILogEntity } from './schema/externalAPILog';
import { WikiTiddler } from './schema/wiki';
import { WikiEmbeddingEntity, WikiEmbeddingStatusEntity } from './schema/wikiEmbedding';
import { WikiToolReceiptEntity } from './schema/wikiToolReceipt';
import { WikiWorkflowBindingEntity } from './schema/wikiWorkflowBinding';
import { SettingsWriteQueue, writeSettingsFile } from './settingsFileIO';

// Schema config interface
interface SchemaConfig {
  entities: BaseDataSourceOptions['entities'];
  migrations?: BaseDataSourceOptions['migrations'];
  synchronize: boolean;
  migrationsRun: boolean;
}

export async function deleteSQLiteDatabaseFiles(databasePath: string): Promise<void> {
  for (const filePath of [databasePath, `${databasePath}-wal`, `${databasePath}-shm`]) {
    if (await fs.pathExists(filePath)) {
      await fs.unlink(filePath);
    }
  }
}

function isSettingsObject(value: unknown): value is Partial<ISettingFile> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

@injectable()
export class DatabaseService implements IDatabaseService {
  // Database connection pool
  private readonly dataSources = new Map<string, DataSource>();
  // Schema registry, mapping key prefix to schema config
  private readonly schemaRegistry = new Map<string, SchemaConfig>();

  // Settings related fields
  private settingFileContent: Partial<ISettingFile> | undefined;
  private settingBackupStream: rotateFs.RotatingFileStream | undefined;
  private readonly settingsWriteQueue = new SettingsWriteQueue();

  async initializeForApp(): Promise<void> {
    logger.debug('starting', {
      function: 'DatabaseService.initializeForApp',
    });
    // Initialize settings folder and load settings
    ensureSettingFolderExist();
    const rawSettings = settings.getSync();
    // Guard against corrupted settings files that contain a non-object root value (e.g. a JSON string).
    // Such files pass JSON.parse without error but cause "Cannot create property 'x' on string" when
    // setSetting() tries to write into them.
    this.settingFileContent = isSettingsObject(rawSettings) ? rawSettings : {};
    // Initialize settings backup stream
    try {
      this.settingBackupStream = rotateFs.createStream(`settings.json.bak`, {
        size: '10M',
        interval: '1d',
        maxFiles: 3,
        path: settings.file().replace(/settings\.json$/, ''),
      });
    } catch (error) {
      logger.error('Error initializing setting backup file', { function: 'DatabaseService.initializeForApp', error });
    }

    // Ensure database folder exists
    await fs.ensureDir(CACHE_DATABASE_FOLDER);
    // Register default app database schema
    this.registerSchema('app', {
      entities: [], // Put app-level entities here
      migrations: [], // App-level migrations
      synchronize: false,
      migrationsRun: true,
    });
    this.registerSchema('wiki', {
      entities: [WikiTiddler], // Wiki related entities
      synchronize: true,
      migrationsRun: false,
    });
    this.registerSchema('wikiEmbedding', {
      entities: [WikiEmbeddingEntity, WikiEmbeddingStatusEntity],
      synchronize: true,
      migrationsRun: false,
    });
    this.registerSchema(MEME_LOOP_DATABASE_KEY, {
      entities: [
        AgentDefinitionEntity,
        AgentInstanceEntity,
        AgentInstanceMessageEntity,
        AgentBrowserTabEntity,
        AgentGoalEntity,
        ScheduledTaskEntity,
        ConversationAttachmentReferenceEntity,
        ConversationBranchEntity,
        ConversationEditDraftEntity,
        ConversationForkEntity,
        ConversationWorkspaceChoiceEntity,
        WikiToolReceiptEntity,
        WikiWorkflowBindingEntity,
        AgentRunStateEntity,
        AgentRunExecutionLeaseEntity,
        ConversationMessageDetailEntity,
        ConversationEventEntity,
        ConversationEventSequenceEntity,
        ConversationTurnTombstoneEntity,
        ConversationMetadataFieldEntity,
        ConversationListStateEntity,
        ConversationTimelineStateEntity,
        ConversationTimelineEntryEntity,
        ConversationTimelineRankCheckpointEntity,
        AgentLoopCheckpointEntity,
        AgentLoopCheckpointExecutionLeaseEntity,
      ],
      // initializePersonaDatabase checks both tables before explicitly synchronizing.
      synchronize: false,
      migrationsRun: false,
    });
    this.registerSchema('externalApi', {
      entities: [ExternalAPILogEntity],
      synchronize: true,
      migrationsRun: false,
    });
  }

  /**
   * Register schema config for a specific key prefix
   */
  public registerSchema(keyPrefix: string, config: SchemaConfig): void {
    this.schemaRegistry.set(keyPrefix, config);
    logger.debug(`Schema registered for prefix: ${keyPrefix}`);
  }

  /**
   * Get database file path for a given key
   */
  private getDatabasePathSync(key: string): string {
    // Use in-memory database for unit tests to speed up
    if (process.env.NODE_ENV === 'test' && !process.env.E2E_TEST) {
      return ':memory:';
    }
    return path.resolve(CACHE_DATABASE_FOLDER, `${key}-cache.db`);
  }

  /**
   * Initialize database for a given key
   */
  public async initializeDatabase(key: string, options: DatabaseInitOptions = {}): Promise<void> {
    const databasePath = this.getDatabasePathSync(key);

    // Skip if database already exists (except in test environment where we always use fresh in-memory DB)
    if (!isTest && (await fs.exists(databasePath))) {
      if (key === MEME_LOOP_DATABASE_KEY) await this.getDatabase(key, options);
      logger.debug(`Database already exists for key: ${key} at ${databasePath}`);
      return;
    }

    await fs.ensureDir(CACHE_DATABASE_FOLDER);

    try {
      // Get schema config for the key
      const schemaConfig = this.getSchemaConfigForKey(key);

      // Create and initialize database
      const dataSource = new DataSource({
        type: 'better-sqlite3',
        database: databasePath,
        entities: schemaConfig.entities,
        migrations: schemaConfig.migrations,
        synchronize: schemaConfig.synchronize,
        migrationsRun: schemaConfig.migrationsRun,
        logging: false,
        nativeBinding: SQLITE_BINARY_PATH,
        // Add safer options to prevent crashes on cleanup
        prepareDatabase: (database: Database) => {
          // Set a busy timeout to handle concurrent access
          database.pragma('busy_timeout = 5000');
          // Optimize for safety over performance
          database.pragma('synchronous = NORMAL');
        },
      });

      if (key === MEME_LOOP_DATABASE_KEY) await initializePersonaDatabase(dataSource);
      else await dataSource.initialize();

      // Load sqlite-vec extension for embedding databases if enabled
      if (options.enableVectorSearch) {
        try {
          logger.info(`Attempting to load sqlite-vec extension for database key: ${key}`);
          await this.loadSqliteVecExtension(dataSource);
        } catch (error) {
          logger.warn(`sqlite-vec extension failed to load during initialization for key: ${key}, continuing without vector search functionality`, {
            error,
          });
          // Don't throw - allow the database to work without vector functionality
        }
      }

      await dataSource.destroy();
      logger.info(`Database initialized for key: ${key}`);
    } catch (error) {
      logger.error(`Error initializing database for key: ${key}`, { error });
      throw error;
    }
  }

  /**
   * Get database connection for a given key
   */
  public async getDatabase(key: string, options: DatabaseInitOptions = {}): Promise<DataSource> {
    if (!this.dataSources.has(key)) {
      try {
        const schemaConfig = this.getSchemaConfigForKey(key);

        const dataSource = new DataSource({
          type: 'better-sqlite3',
          database: this.getDatabasePathSync(key),
          entities: schemaConfig.entities,
          migrations: schemaConfig.migrations,
          synchronize: schemaConfig.synchronize,
          migrationsRun: schemaConfig.migrationsRun,
          logging: false,
          nativeBinding: SQLITE_BINARY_PATH,
          // Add safer options to prevent crashes on cleanup
          prepareDatabase: (database: Database) => {
            // Set a busy timeout to handle concurrent access
            database.pragma('busy_timeout = 5000');
            // Optimize for safety over performance
            database.pragma('synchronous = NORMAL');
          },
        });

        if (key === MEME_LOOP_DATABASE_KEY) await initializePersonaDatabase(dataSource);
        else await dataSource.initialize();

        // Load sqlite-vec extension if vector search is enabled
        if (options.enableVectorSearch) {
          try {
            await this.loadSqliteVecExtension(dataSource);
          } catch (error) {
            logger.warn(`sqlite-vec extension failed to load for key: ${key}, continuing without vector search functionality`, {
              error,
            });
          }
        }

        this.dataSources.set(key, dataSource);
        logger.debug(`Database connection established for key: ${key}`);

        return dataSource;
      } catch (error) {
        logger.error(`Failed to get database for key: ${key}`, { error });
        // TypeORM.initialize() destroys the connection when schema setup fails.
        // Preserve the original error so the host can run its recovery flow.
        throw error;
      }
    }

    return this.dataSources.get(key)!;
  }

  /**
   * Get database file information like whether it exists and its size in bytes.
   */
  public async getDatabaseInfo(key: string): Promise<{ exists: boolean; size?: number }> {
    const databasePath = this.getDatabasePathSync(key);
    if (databasePath === ':memory:') {
      return { exists: true, size: undefined };
    }

    try {
      const exists = await fs.pathExists(databasePath);
      if (!exists) return { exists: false };
      const stat = await fs.stat(databasePath);
      return { exists: true, size: stat.size };
    } catch (error) {
      logger.error(`getDatabaseInfo failed for key: ${key}`, { error });
      return { exists: false };
    }
  }

  /**
   * Get the database file path for a given key
   */
  public async getDatabasePath(key: string): Promise<string> {
    return this.getDatabasePathSync(key);
  }

  /**
   * Delete the database file for a given key and close any active connection.
   */
  public async deleteDatabase(key: string): Promise<void> {
    try {
      // Close and remove from pool if exists
      if (this.dataSources.has(key)) {
        try {
          await this.dataSources.get(key)?.destroy();
        } catch (error) {
          logger.warn(`Failed to destroy datasource for key: ${key} before deletion`, { error });
        }
        this.dataSources.delete(key);
      }

      const databasePath = this.getDatabasePathSync(key);
      if (databasePath !== ':memory:') {
        await deleteSQLiteDatabaseFiles(databasePath);
        logger.info(`Database file and SQLite sidecars deleted for key: ${key}`);
      }
    } catch (error) {
      logger.error(`deleteDatabase failed for key: ${key}`, { error });
      throw error;
    }
  }

  public async readWikiConfig(wikiFolderLocation: string) {
    return readTidgiConfig(wikiFolderLocation);
  }

  /**
   * Close database connection for a given key
   */
  public async closeAppDatabase(key: string, drop = false): Promise<void> {
    if (this.dataSources.has(key)) {
      try {
        const dataSource = this.dataSources.get(key)!;
        this.dataSources.delete(key);

        if (drop) {
          await dataSource.dropDatabase();
          await fs.unlink(this.getDatabasePathSync(key));
          logger.info(`Database dropped and file deleted for key: ${key}`);
        } else {
          // Before destroying, ensure all prepared statements are finalized
          // This is important for better-sqlite3 to avoid crashes
          if (dataSource.isInitialized) {
            try {
              // Get the underlying driver to check for any pending operations
              const driver = dataSource.driver as { databaseConnection?: { inTransaction?: boolean } };
              if (driver.databaseConnection?.inTransaction) {
                logger.warn(`Database ${key} has pending transaction, this may cause issues`);
              }

              // Close connection gracefully with TypeORM
              await dataSource.destroy();
              logger.info(`Database connection closed for key: ${key}`);
            } catch (destroyError) {
              logger.error(`Error during dataSource.destroy() for key: ${key}`, { error: destroyError });
              throw destroyError;
            }
          } else {
            logger.warn(`Database ${key} was not initialized, skipping destroy`);
          }
        }
      } catch (error) {
        logger.error(`Failed to close database for key: ${key}`, { error });
        throw error;
      }
    } else {
      logger.debug(`Database ${key} not found in dataSources, already closed or never opened`);
    }
  }

  /**
   * Close all database connections
   * This should be called before app quit to prevent crashes in better-sqlite3 cleanup
   */
  public async closeAllDatabases(): Promise<void> {
    logger.info(`Closing all database connections, total: ${this.dataSources.size}`);
    // Collect all keys first to avoid modification during iteration
    const keys = Array.from(this.dataSources.keys());
    logger.info(`Database keys to close: ${keys.join(', ')}`);

    for (const key of keys) {
      try {
        logger.debug(`Starting to close database: ${key}`);
        await this.closeAppDatabase(key);
        logger.debug(`Successfully closed database: ${key}`);
      } catch (error) {
        logger.error(`Failed to close database during shutdown: ${key}`, { error });
      }
    }

    // Close backup stream
    if (this.settingBackupStream) {
      try {
        this.settingBackupStream.end();
        this.settingBackupStream = undefined;
      } catch (error) {
        logger.error('Failed to close settings backup stream', { error });
      }
    }

    logger.info('All database connections closed');
  }

  /**
   * Get schema config for a given key
   */
  private getSchemaConfigForKey(key: string): SchemaConfig {
    // First, try to find exact match for the key
    if (this.schemaRegistry.has(key)) {
      return this.schemaRegistry.get(key)!;
    }

    // Special handling for wiki databases: extract prefix, e.g. "wiki-123" => "wiki"
    const prefix = key.split('-')[0];
    if (prefix === 'wiki' && this.schemaRegistry.has(prefix)) {
      return this.schemaRegistry.get(prefix)!;
    }

    // If no schema config found, return default config
    logger.warn(`No schema config found for key: ${key}, using default config`);
    return {
      entities: [],
      synchronize: false,
      migrationsRun: false,
    };
  }

  // Settings related methods
  public setSetting<K extends keyof ISettingFile>(key: K, value: ISettingFile[K]) {
    if (!this.settingFileContent) {
      logger.error('setSetting called before initializeForApp()');
      return;
    }
    const settingFile = this.settingFileContent;
    settingFile[key] = value;
    void this.debouncedStoreSettingsToFile();
    // Make infrequent backup of setting file, preventing re-install/upgrade from corrupting the file.
    this.debouncedStoreSettingsToBackupFile();
  }

  /**
   * Load sqlite-vec extension for vector operations
   */
  private async loadSqliteVecExtension(dataSource: DataSource): Promise<void> {
    try {
      // Get the underlying better-sqlite3 database instance
      const driver = dataSource.driver as { databaseConnection?: Database };
      const database = driver.databaseConnection;

      if (!database) {
        throw new Error('Could not get underlying SQLite database connection');
      }

      // Load sqlite-vec extension
      logger.debug('Loading sqlite-vec extension...');
      sqliteVec.load(database);

      // Test that sqlite-vec is working
      const result: unknown = await dataSource.query('SELECT vec_version() as version');
      const version = Array.isArray(result) && result.length > 0 && result[0] && typeof result[0] === 'object' && 'version' in result[0]
        ? String((result[0] as { version: unknown }).version)
        : 'unknown';
      logger.info(`sqlite-vec loaded successfully, version: ${version}`);

      // The vec0 virtual tables will be created dynamically by WikiEmbeddingService
      // based on the dimensions needed
    } catch (error) {
      logger.error('Failed to load sqlite-vec extension:', {
        error,
        sqliteVecAvailable: typeof sqliteVec !== 'undefined',
      });
      throw new Error(`sqlite-vec extension failed to load: ${(error as Error).message}`);
    }
  }

  public setSettingImmediately<K extends keyof ISettingFile>(key: K, value: ISettingFile[K]) {
    if (!this.settingFileContent) {
      logger.error('setSettingImmediately called before initializeForApp()');
      return;
    }
    const settingFile = this.settingFileContent;
    settingFile[key] = value;
    void this.debouncedStoreSettingsToFile();
  }

  public getSetting<K extends keyof ISettingFile>(key: K): ISettingFile[K] | undefined {
    if (!this.settingFileContent) {
      logger.error('getSetting called before initializeForApp()', {
        key,
        stack: new Error().stack,
      });
      return undefined;
    }
    const settingFile = this.settingFileContent;
    return settingFile[key];
  }

  private readonly debouncedStoreSettingsToFile = debounce(this.immediatelyStoreSettingsToFile.bind(this), DEBOUNCE_SAVE_SETTING_FILE);
  private readonly debouncedStoreSettingsToBackupFile = debounce(this.immediatelyStoreSettingsToBackupFile.bind(this), DEBOUNCE_SAVE_SETTING_BACKUP_FILE);

  public immediatelyStoreSettingsToBackupFile() {
    if (!this.settingFileContent) return;
    this.settingBackupStream?.write(JSON.stringify(this.settingFileContent) + '\n', 'utf8');
  }

  public async immediatelyStoreSettingsToFile() {
    if (!this.settingFileContent) {
      logger.error('immediatelyStoreSettingsToFile called before initializeForApp()');
      return;
    }
    await this.settingsWriteQueue.enqueue(async () => {
      try {
        // Serialize the full in-memory object at write time. This preserves
        // fields introduced by newer versions that this process does not know.
        await writeSettingsFile(settings.file(), this.settingFileContent, process.platform);
      } catch (error) {
        logger.error('Setting file format bad in debouncedSetSettingFile, will try force writing', { error });
        ensureSettingFolderExist();
        fixSettingFileWhenError(error as Error);
        await writeSettingsFile(settings.file(), this.settingFileContent, process.platform);
      }
    });
  }
}
