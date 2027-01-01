import { enableCompileCache, flushCompileCache } from 'node:module';

// Node handles ESM and CommonJS without replacing Module._compile.
enableCompileCache();
export { flushCompileCache };
