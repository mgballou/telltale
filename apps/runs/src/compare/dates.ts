import { instant } from 'agent-logs'
import { addDays, differenceInCalendarDays, format, isSameMonth, isSameYear, startOfDay } from 'date-fns'
import type { DateRangeValue } from '../reader/api'
import type { Periods } from './address'

export function trailing(days: number, end = addDays(startOfDay(new Date()), 1)): DateRangeValue {
  // A day that starts at 01:00 can carry that hour into neighboring days.
  const endDay = startOfDay(end)
  return {
    start: instant(startOfDay(addDays(endDay, -days)).getTime()),
    end: instant(endDay.getTime()),
  }
}

export function paired(periodB: DateRangeValue): Periods {
  const days = differenceInCalendarDays(periodB.end, periodB.start)
  return { periodA: trailing(days, new Date(periodB.start)), periodB }
}

export function dateLabel({ start, end }: DateRangeValue, year = true): string {
  const last = end - 1
  const acrossYears = !isSameYear(start, last)
  const first = format(start, acrossYears ? 'MMM d, yyyy' : 'MMM d')
  const suffix = year || acrossYears ? ', yyyy' : ''
  if (differenceInCalendarDays(last, start) === 0) return format(start, 'MMM d' + suffix)
  return first + ' – ' + format(last, (isSameMonth(start, last) ? 'd' : 'MMM d') + suffix)
}
