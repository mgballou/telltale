import { instant } from 'agent-logs'
import type { DateRangeValue } from '../reader/api'

export interface Periods {
  readonly periodA: DateRangeValue
  readonly periodB: DateRangeValue
}

function period(raw: string | null): DateRangeValue | null {
  if (!raw || !/^\d+,\d+$/.test(raw)) return null
  const [start, end] = raw.split(',').map(Number)
  if (start === undefined || end === undefined || start >= end || end > 8.64e15) return null
  return { start: instant(start), end: instant(end) }
}

export function readPeriods(query: string): Periods | null {
  const params = new URLSearchParams(query)
  const periodA = period(params.get('a'))
  const periodB = period(params.get('b'))
  return periodA && periodB ? { periodA, periodB } : null
}

export function periodQuery(periods?: Periods): string {
  if (!periods) return ''
  const pair = ({ start, end }: DateRangeValue): string => [start, end].join(',')
  return `?a=${pair(periods.periodA)}&b=${pair(periods.periodB)}`
}
