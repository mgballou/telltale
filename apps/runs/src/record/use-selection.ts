// The page's selection for React. While the run plays the playhead can pass many steps a second,
// so a view that follows play reads the selection no more often than `playEveryMs`, and once more
// when it stops.

import { useEffect, useState } from 'react'

import type { RecordController, Selection } from './controller'

export function useSelection(controller: RecordController, playEveryMs: number): Selection | null {
  const [selection, setSelection] = useState(controller.selection)

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null
    let read = 0
    const put = (): void => {
      if (timer !== null) clearTimeout(timer)
      timer = null
      read = Date.now()
      setSelection(controller.selection)
    }
    put()
    const off = controller.subscribe((change) => {
      if (change.what === 'playing') {
        if (!controller.playing) put()
        return
      }
      if (change.what !== 'selection') return
      const wait = change.source === 'play' ? read + playEveryMs - Date.now() : 0
      if (wait <= 0) put()
      else timer ??= setTimeout(put, wait)
    })
    return () => {
      off()
      if (timer !== null) clearTimeout(timer)
    }
  }, [controller, playEveryMs])

  return selection
}
