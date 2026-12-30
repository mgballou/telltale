import { useEffect, useState } from 'react'

import { Button } from '@/components/primitives/button'

const SAID_MS = 2000

/** Copies `text` and says so in its own label. */
export function CopyButton({ text, label, ariaLabel, size = 'sm' }: { readonly text: string; readonly label: string; readonly ariaLabel?: string; readonly size?: 'sm' | 'md' }) {
  const [said, setSaid] = useState<string | null>(null)
  useEffect(() => {
    if (said === null) return
    const timer = setTimeout(() => { setSaid(null) }, SAID_MS)
    return () => { clearTimeout(timer) }
  }, [said])
  const copy = async (): Promise<void> => {
    try {
      await navigator.clipboard.writeText(text)
      setSaid('Copied')
    } catch {
      setSaid('Could not copy')
    }
  }
  return (
    <>
      <Button size={size} {...(ariaLabel === undefined ? {} : { ariaLabel })} onClick={() => void copy()}>{said ?? label}</Button>
      <span role="status" className="sr-only">{said ?? ''}</span>
    </>
  )
}
