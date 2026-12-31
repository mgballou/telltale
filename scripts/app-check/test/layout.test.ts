import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { expect, it } from 'vitest'

import { SNAPSHOT } from '../../app-check-m1/scan.ts'
import layout, { rescanAfterRemoval } from '../../app-check-m2/layout.ts'
import type { CheckContext } from '../check-api.ts'

it.each(['done', 'cancelled'])('checks the saved layout after its own full rescan (%s)', async (outcome) => {
  const profile = mkdtempSync(join(tmpdir(), 'layout-check-'))
  try {
    mkdirSync(join(profile, 'data'))
    const saved = join(profile, 'data', SNAPSHOT)
    const remaining = { projectId: 'remaining', x: 20, y: 40 }
    const fixture = { projectId: 'fixture', x: 0, y: 0 }
    const entries = [{ projectId: remaining.projectId }]
    writeFileSync(saved, JSON.stringify({ layout: [remaining, fixture], entries }))
    const marks: { detail: Record<string, string> }[] = [{ detail: { kind: 'scan-finished', scanId: 'launch', outcome: 'done' } }]
    const ctx = {
      profile,
      timeoutSeconds: 1,
      page: {
        evaluate: (expression: string) => {
          const from = Number(/\.slice\((\d+)\)/.exec(expression)?.[1])
          return Promise.resolve(marks.slice(from))
        },
        getByTestId: (id: string) => ({
          click: () => {
            expect(id).toBe('rescan-full')
            marks.push({ detail: { kind: 'scan-started', scanId: 'rescan', mode: 'full' } })
            if (outcome === 'done') writeFileSync(saved, JSON.stringify({ layout: [remaining], entries }))
            marks.push({ detail: { kind: 'scan-finished', scanId: 'rescan', outcome } })
            return Promise.resolve()
          },
        }),
      },
    } as unknown as CheckContext
    if (outcome === 'done') {
      const field = await rescanAfterRemoval(ctx)
      expect([...field.centers]).toEqual([['remaining', { x: 20, y: 40 }]])
    } else {
      await expect(rescanAfterRemoval(ctx)).rejects.toThrow('did not succeed')
    }
  } finally {
    rmSync(profile, { recursive: true, force: true })
  }
})

it('asks for Git on the PATH, since a slot stays until Git has answered for every folder', async () => {
  const context = { barePath: true, step: <T>(_name: string, fn: () => Promise<T>): Promise<T> => fn() }
  await expect(layout.run(context as unknown as CheckContext)).rejects.toThrow('without --bare-path')
})
