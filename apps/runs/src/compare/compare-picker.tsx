import { useRef, useState } from 'react'

import { Button } from '../components/primitives/button'
import { DateRange } from '../components/primitives/date-range'
import type { DateRangeProps } from '../components/primitives/date-range'
import type { DateRangeValue } from '../reader/api'
import type { Periods } from './address'
import { paired, trailing } from './dates'

interface PickerProps extends Periods, Pick<DateRangeProps, 'minDate' | 'maxDate'> {
  readonly loading: boolean
  readonly emptyA?: boolean
  readonly emptyB?: boolean
  readonly onPeriodsChange: (periods: Periods) => void
}

export function ComparePicker({ periodA, periodB, loading, emptyA, emptyB, onPeriodsChange, ...bounds }: PickerProps) {
  const [open, setOpen] = useState<'A' | 'B' | null>(null)
  const [draft, setDraft] = useState<Periods | null>(null)
  // Radix restores focus after unmount. Returning to B then would dismiss A.
  const handingOff = useRef(false)
  const primary = (next: DateRangeValue): void => {
    handingOff.current = true
    setDraft(paired(next))
    setOpen('A')
  }
  const toggle = (side: 'A' | 'B', show: boolean): void => {
    if (!show && side !== open) return
    setDraft(null)
    setOpen(show ? side : null)
  }

  return (
    <div className="flex gap-2">
      <DateRange {...bounds} value={draft?.periodA ?? periodA} labelPrefix="Period A" disabled={loading}
        open={open === 'A'} onOpenChange={(show) => { toggle('A', show) }}
        warning={!draft && emptyA ? '0 runs in Period A' : undefined}
        onChange={(next) => { onPeriodsChange({ periodA: next, periodB: draft?.periodB ?? periodB }) }}>
        <div><p className="text-rx-dim">2. Compare to</p>Select window to compare to</div>
      </DateRange>
      <DateRange {...bounds} value={draft?.periodB ?? periodB} labelPrefix="Period B" disabled={loading}
        open={open === 'B'} onOpenChange={(show) => { toggle('B', show) }}
        warning={emptyB ? '0 runs in Period B' : undefined}
        onCloseAutoFocus={event => {
          if (handingOff.current) event.preventDefault()
          handingOff.current = false
        }}
        onChange={primary}>
        <p className="text-rx-dim">1. Primary window</p>
        <div className="flex justify-between gap-1">
          {[7, 14, 30].map(days => (
            <Button key={days} size="sm" onClick={() => { primary(trailing(days)) }}>Last {days}d</Button>
          ))}
        </div>
      </DateRange>
    </div>
  )
}

export function PickerGallery() {
  const [periods, setPeriods] = useState(() => paired(trailing(7)))
  return (
    <div className="grid justify-start gap-3">
      <div data-gallery-id="date-range">
        <DateRange value={periods.periodB} onChange={(next) => { setPeriods(paired(next)) }} />
      </div>
      <div data-gallery-id="compare-picker">
        <ComparePicker {...periods} loading={false} emptyA emptyB onPeriodsChange={setPeriods} />
      </div>
      <ComparePicker {...periods} loading onPeriodsChange={setPeriods} />
    </div>
  )
}
