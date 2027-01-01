/**
 * Protocol scheme used for deep linking and wiki content serving.
 *
 * Keep this file renderer-safe: do not import `environment.ts` here because that
 * transitively imports Electron-only code via `isElectronDevelopment`.
 */
const isTestProtocol = process.env.NODE_ENV === 'test' || process.env.TIDGI_TEST_SCENARIO !== undefined;

export const TIDGI_PROTOCOL_SCHEME = isTestProtocol ? 'tidgi-test' : 'tidgi';

// TiddlyWeb registers its browser sync adaptor only for protocols starting with
// "http". Carry its HTTP routes over paired RPC, without opening a listening port.
export const WIKI_RPC_SCHEME = 'http+tidgi-wiki';
