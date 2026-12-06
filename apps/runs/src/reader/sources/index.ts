// The reader's sources: the saved config, the id rule, the view, and the focus rule.

import { absPath } from 'agent-logs'
import type { Source } from 'agent-logs'

import type { SourceFolder } from '../bridge'
import { defaultLabelOf } from './config'
import { sourceIdOf } from './id'
import { sourceOf } from './view'

export * from './config'
export * from './focus'
export * from './id'
export * from './requests'
export * from './view'

/** A folder Rust holds open, as a `Source` with nothing indexed yet. */
export function sourceOfFolder(folder: SourceFolder, machineName: string | null = null): Source {
  return sourceOf(
    {
      id: sourceIdOf(folder.path),
      rootPath: absPath(folder.path),
      runner: folder.runner,
      label: defaultLabelOf(folder.path, machineName),
      host: null,
      addedAt: 0,
      lastScannedAt: null,
    },
    undefined,
  )
}
