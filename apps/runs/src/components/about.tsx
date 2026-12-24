import { PACKAGE_NAME, PRICES_VERSION } from 'agent-logs'
import readerPackage from 'agent-logs/package.json'
import { useState } from 'react'

import appPackage from '../../package.json'
import { APP_NAME } from '../app-name'
import { Button } from './primitives/button'
import { Modal } from './primitives/modal'

const appVersion = appPackage.version
const details = [
  ['App', APP_NAME],
  ['App version', appVersion],
  ['Reader', `${PACKAGE_NAME} ${readerPackage.version}`],
  ['Price list', PRICES_VERSION],
] as const

const copyText = details.map(([label, value]) => `${label}: ${value}`).join('\n')

function CopyDetails() {
  const [status, setStatus] = useState('')

  const copy = async (): Promise<void> => {
    try {
      await navigator.clipboard.writeText(copyText)
      setStatus('Copied')
    } catch {
      setStatus('Could not copy')
    }
  }

  return (
    <>
      <span role="status" className="self-center font-sans text-body text-rx-dim">{status}</span>
      <Button size="sm" onClick={() => void copy()}>Copy</Button>
    </>
  )
}

export function About() {
  const [open, setOpen] = useState(false)

  return (
    <>
      <button
        type="button"
        aria-haspopup="dialog"
        className="rounded-sm font-mono text-data text-rx-dim hover:text-rx-fg hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-rx-focus"
        onClick={() => { setOpen(true) }}
      >
        v{appVersion}
      </button>
      <Modal open={open} onOpenChange={setOpen} title={`About ${APP_NAME}`} width="sm" footer={<CopyDetails />}>
        <dl className="grid gap-2 font-sans text-body">
          {details.map(([label, value]) => (
            <div key={label} className="grid grid-cols-[1fr_2fr] gap-3">
              <dt className="text-rx-dim">{label}</dt>
              <dd className="break-words font-mono text-data">{value}</dd>
            </div>
          ))}
        </dl>
      </Modal>
    </>
  )
}
