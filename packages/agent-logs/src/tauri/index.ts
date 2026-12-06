/**
 * Tauri file-access adapter entry point for `agent-logs/tauri`.
 *
 * Imports nothing outside the package: the app passes `@tauri-apps/plugin-fs` in.
 */
export { SEEK_START, tauriFileAccess } from './file-access.js'
export type { TauriDirEntry, TauriFileHandle, TauriFileInfo, TauriFsSubset } from './file-access.js'
export { isScopeRefusal, pluginErrorText, reasonOfPluginError } from './plugin-error.js'
