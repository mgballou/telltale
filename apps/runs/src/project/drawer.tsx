import type { RefObject } from 'react'
import { useState } from 'react'

import { Button } from '@/components/primitives/button'
import { Tabs } from '@/components/primitives/tabs'
import type { ProjectView } from '../reader/api'
import { GoalsTab } from './goals-tab'
import type { GoalsTabProps } from './goals-tab'
import type { RunsTableProps } from './runs-table'
import { TotalsTab } from './totals-tab'
import { TrendsTab } from './trends-tab'
import type { TrendsTabProps } from './trends-tab'

const TABS = [{ value: 'totals', label: 'Totals & runs' }, { value: 'trends', label: 'Trends' }, { value: 'goals', label: 'Did it ship?' }] as const
export type DrawerTab = (typeof TABS)[number]['value']

interface DrawerProps {
  readonly view: ProjectView | null
  readonly runs: Omit<RunsTableProps, 'view'>
  readonly goals: GoalsTabProps
  readonly trends: TrendsTabProps
  /** The tab last shown, which outlives this screen while a run or a goal is open. */
  readonly tabPlace: RefObject<DrawerTab>
  readonly onCompare: () => void
}

export function Drawer({ view, runs, goals, trends, tabPlace, onCompare }: DrawerProps) {
  const [tab, setTab] = useState(tabPlace.current)
  const show = (next: DrawerTab): void => {
    tabPlace.current = next
    setTab(next)
  }
  return (
    <aside aria-label="Project details" className="flex h-full w-1/2 min-w-[480px] shrink-0 flex-col overflow-y-auto border-l border-rx-border bg-rx-bar px-4">
      <header className="flex shrink-0 items-center justify-between border-b border-rx-border pt-2">
        <Tabs variant="drawer" ariaLabel="Project views" items={TABS} value={tab} onValueChange={show} />
        <Button focusKey="compare" onClick={onCompare}>Compare periods</Button>
      </header>
      {tab === 'totals' ? <TotalsTab view={view} runs={runs} /> : tab === 'goals' ? <GoalsTab {...goals} /> : <TrendsTab {...trends} />}
    </aside>
  )
}
