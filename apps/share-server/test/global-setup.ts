import type { TestProject } from 'vitest/node'

import { throwawayPostgres } from '../dev/postgres.ts'

declare module 'vitest' {
  export interface ProvidedContext {
    readonly postgresUrl: string
  }
}

/** The tests need a real Postgres: the one `TEST_DATABASE_URL` names, or one started here. */
export default async function setup(project: TestProject): Promise<(() => Promise<void>) | undefined> {
  const given = process.env['TEST_DATABASE_URL']
  if (given !== undefined && given !== '') {
    project.provide('postgresUrl', given)
    return undefined
  }
  const server = await throwawayPostgres()
  project.provide('postgresUrl', server.url)
  return () => server.stop()
}
