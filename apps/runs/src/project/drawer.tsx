import { useState } from 'react'

import { Button } from '@/components/primitives/button'
import { Tabs } from '@/components/primitives/tabs'
import type { ProjectView } from '../reader/api'
import type { RunsTableProps } from './runs-table'
import { TotalsTab } from './totals-tab'
import { TrendsTab } from './trends-tab'
import type { TrendsTabProps } from './trends-tab'

const TABS = [{ value: 'totals', label: 'Totals & runs' }, { value: 'trends', label: 'Trends' }] as const

interface DrawerProps {
  readonly view: ProjectView | null
  readonly runs: Omit<RunsTableProps, 'view'>
  readonly trends: TrendsTabProps
}

export function Drawer({ view, runs, trends }: DrawerProps) {
  const [tab, setTab] = useState<'totals' | 'trends'>('totals')
  return (
    <aside aria-label="Project details" className="flex h-full w-1/2 min-w-[480px] shrink-0 flex-col overflow-y-auto border-l border-rx-border bg-rx-bar px-4">
      <header className="flex shrink-0 items-center justify-between border-b border-rx-border pt-2">
        <Tabs variant="drawer" ariaLabel="Project views" items={TABS} value={tab} onValueChange={setTab} />
        <span title="Period comparison is coming in a later release">
          <Button disabled onClick={() => undefined}>Compare periods</Button>
        </span>
      </header>
      {tab === 'totals' ? <TotalsTab view={view} runs={runs} /> : <TrendsTab {...trends} />}
    </aside>
  )
}
