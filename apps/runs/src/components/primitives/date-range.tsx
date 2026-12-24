import { instant } from 'agent-logs'
import type { Instant } from 'agent-logs'
import { addDays, differenceInCalendarDays, startOfDay } from 'date-fns'
import { Popover } from 'radix-ui'
import { useState } from 'react'
import type { ReactNode } from 'react'
import { DayPicker } from 'react-day-picker'

import { dateLabel } from '../../compare/dates'
import type { DateRangeValue } from '../../reader/api'
import { Button, buttonVariants } from './button'

export interface DateRangeProps {
  readonly value: DateRangeValue
  readonly minDate?: Instant
  readonly maxDate?: Instant
  readonly labelPrefix?: string
  readonly disabled?: boolean
  readonly open?: boolean
  readonly onOpenChange?: (open: boolean) => void
  readonly onCloseAutoFocus?: (event: Event) => void
  readonly onChange: (next: DateRangeValue) => void
  readonly children?: ReactNode
  readonly warning?: string | undefined
}

// The shadcn calendar uses DayPicker. Keep the click order for validation:
// DayPicker's default range handler swaps inverted endpoints.
function Calendar({ value, minDate, maxDate, onChange, warning }: DateRangeProps) {
  const [anchor, setAnchor] = useState<Date>()
  const [error, setError] = useState('')
  const from = anchor ?? new Date(value.start)
  const to = anchor ? undefined : startOfDay(value.end - 1)
  const disabled = [
    ...(minDate === undefined ? [] : [{ before: startOfDay(minDate) }]),
    ...(maxDate === undefined ? [] : [{ after: startOfDay(maxDate) }]),
  ]

  return (
    <>
      <DayPicker
        mode="range"
        defaultMonth={from}
        selected={{ from, to }}
        disabled={disabled}
        weekStartsOn={1}
        onSelect={(_, day) => {
          setError('')
          if (!anchor) {
            setAnchor(day)
          } else if (day < anchor) {
            setError('Start must precede end')
          } else if (differenceInCalendarDays(day, anchor) >= 366) {
            setError('A period is at most 366 days')
          } else {
            onChange({
              start: instant(startOfDay(anchor).getTime()),
              end: instant(startOfDay(addDays(day, 1)).getTime()),
            })
          }
        }}
        classNames={{
          root: 'relative',
          nav: 'absolute inset-x-0 flex justify-between',
          button_previous: 'size-7 flex items-center justify-center rounded hover:bg-rx-hover',
          button_next: 'size-7 flex items-center justify-center rounded hover:bg-rx-hover',
          chevron: 'size-4 fill-current',
          month_caption: 'h-8 text-center leading-7',
          weekday: 'h-7 text-rx-dim font-normal',
          day: 'size-8 text-center',
          day_button: 'size-8 rounded hover:bg-rx-hover focus-visible:outline focus-visible:outline-rx-focus',
          disabled: 'text-rx-muted',
          range_start: 'rounded-l bg-rx-hover',
          range_end: 'rounded-r bg-rx-hover',
          range_middle: 'bg-rx-hover/60',
          selected: 'font-semibold',
          today: 'underline underline-offset-4',
        }}
      />
      {error && <p role="alert" className="text-bad">{error}</p>}
      <div className="flex items-center justify-between gap-2">
        <span className="text-rx-dim" role="status">{anchor ? 'Select end date' : warning}</span>
        <Button size="sm" disabled={!!anchor} onClick={() => { onChange(value) }}>Apply</Button>
      </div>
    </>
  )
}

export function DateRange(props: DateRangeProps) {
  const { value, labelPrefix = 'Dates', disabled, children, onChange } = props
  const [local, setLocal] = useState(false)
  const setOpen = props.onOpenChange ?? setLocal
  const label = dateLabel(value)
  return (
    <Popover.Root open={props.open ?? local} onOpenChange={setOpen}>
      <Popover.Trigger disabled={disabled} aria-label={labelPrefix + ' ' + label}
        className={buttonVariants({ className: 'px-[10px] data-[state=open]:border-rx-border-strong disabled:opacity-45' })}>
        <svg aria-hidden="true" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor">
          <rect x="1.5" y="3" width="13" height="11.5" rx="2" />
          <path d="M5 1v4m6-4v4M2 7h12" />
        </svg>
        {label}
        <svg aria-hidden="true" width="10" height="6" viewBox="0 0 10 6" fill="none" stroke="currentColor"><path d="m1 1 4 4 4-4" /></svg>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content onCloseAutoFocus={props.onCloseAutoFocus} align="end" sideOffset={6} collisionPadding={10} aria-label={labelPrefix}
          className="z-50 flex max-h-[var(--radix-popover-content-available-height)] flex-col gap-3 overflow-auto rounded-md border border-rx-border bg-rx-panel p-3 font-mono text-data text-rx-fg">
          {children}
          <Calendar {...props} onChange={(next) => {
            setOpen(false)
            onChange(next)
          }} />
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  )
}
