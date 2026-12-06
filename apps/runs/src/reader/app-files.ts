// The app's one `FileAccess`: the package's Tauri adapter over `@tauri-apps/plugin-fs`.
// Every read goes through the plugin's scope, which holds the source folders and nothing else
// (`src-tauri/src/sources.rs`, `src-tauri/capabilities/default.json`).

import * as fs from '@tauri-apps/plugin-fs'
import type { FileAccess } from 'agent-logs'
import { tauriFileAccess } from 'agent-logs/tauri'
import type { TauriFsSubset } from 'agent-logs/tauri'

/** Fails to typecheck if the installed plugin drifts from the shape the adapter calls. */
const plugin: TauriFsSubset = fs

export const appFiles: FileAccess = tauriFileAccess(plugin)
