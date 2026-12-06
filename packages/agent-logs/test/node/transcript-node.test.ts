import { appendFile, copyFile, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

import { nodeFileAccess } from '../../src/node/file-access-node.js'
import { locateTranscript } from '../../src/node/transcript-node.js'
import { absPath, instant } from '../../src/primitives.js'
import { TranscriptMeter } from '../../src/transcript.js'

const files = nodeFileAccess()

const BEFORE_ANY_FILE = instant(0)
const AFTER_EVERY_FILE = instant(4_102_444_800_000)

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'fixtures', 'transcript')

const fixtureLines = async (name: string): Promise<readonly string[]> =>
  (await readFile(join(FIXTURES, name), 'utf8')).split('\n').filter((line) => line.length > 0)

const PROBE_DOLLARS = 0.3984
const CALL_DOLLARS = 0.055829

const scratch = (): Promise<string> => mkdtemp(join(tmpdir(), 'agent-logs-transcript-'))

const PROBE_RECORD = async (): Promise<string> => (await fixtureLines('probe-opus-5.jsonl'))[1] ?? ''
const FOUR_RECORDS = (): Promise<readonly string[]> => fixtureLines('one-call-four-records.jsonl')

describe('locating the transcript, where none and several are both refusals', () => {
  it('says so when there is no directory to look in', async () => {
    const located = await locateTranscript('/no/such/directory/at/all', BEFORE_ANY_FILE)
    expect(located).toEqual({
      kind: 'unlocated',
      why: 'no transcript directory at /no/such/directory/at/all',
    })
  })

  it('identifies the one file created after the pane was', async () => {
    const dir = await scratch()
    await copyFile(join(FIXTURES, 'probe-opus-5.jsonl'), join(dir, 'session.jsonl'))
    expect(await locateTranscript(dir, BEFORE_ANY_FILE)).toEqual({
      kind: 'located',
      path: join(dir, 'session.jsonl'),
    })
  })

  it('refuses to pick when two were created after the pane was', async () => {
    const dir = await scratch()
    await writeFile(join(dir, 'one.jsonl'), '\n')
    await writeFile(join(dir, 'two.jsonl'), '\n')
    const located = await locateTranscript(dir, BEFORE_ANY_FILE)
    expect(located).toEqual({
      kind: 'unlocated',
      why: `2 transcripts in ${dir} were created after this pane was`,
    })
  })

  it('counts what it considered when none was new enough', async () => {
    const dir = await scratch()
    await writeFile(join(dir, 'old.jsonl'), '\n')
    const located = await locateTranscript(dir, AFTER_EVERY_FILE)
    expect(located).toEqual({
      kind: 'unlocated',
      why: `none of the 1 transcripts in ${dir} was created after this pane was`,
    })
  })

  it('ignores files that are not transcripts', async () => {
    const dir = await scratch()
    await writeFile(join(dir, 'notes.md'), 'x')
    await writeFile(join(dir, 'session.jsonl'), '\n')
    expect((await locateTranscript(dir, BEFORE_ANY_FILE)).kind).toBe('located')
  })
})

describe('an absent transcript is unmeasured with a reason, and never a zero', () => {
  it('answers unavailable when the file does not exist', async () => {
    const meter = new TranscriptMeter(files, absPath('/no/such/directory/session.jsonl'))
    expect((await meter.read()).kind).toBe('unavailable')
  })

  it('carries the reason it could not measure', async () => {
    const meter = new TranscriptMeter(files, absPath('/no/such/directory/session.jsonl'))
    const metered = await meter.read()
    expect(metered.kind === 'unavailable' && metered.why).toBe(
      'transcript not found at /no/such/directory/session.jsonl',
    )
  })

  it('answers unavailable when the named file has not been written yet', async () => {
    const dir = await scratch()
    const meter = new TranscriptMeter(files, absPath(join(dir, 'later.jsonl')))
    expect((await meter.read()).kind).toBe('unavailable')
  })

  it('never answers a measured zero for a transcript it could not read', async () => {
    const meter = new TranscriptMeter(files, absPath('/no/such/directory/session.jsonl'))
    expect((await meter.read()).kind).not.toBe('priced')
  })

  it('resolves the file lazily, so a pane polled before its first answer recovers', async () => {
    const dir = await scratch()
    const path = join(dir, 'session.jsonl')
    const meter = new TranscriptMeter(files, absPath(path))
    const before = await meter.read()
    await copyFile(join(FIXTURES, 'probe-opus-5.jsonl'), path)
    const after = await meter.read()
    expect([before.kind, after.kind]).toEqual(['unavailable', 'priced'])
  })

  it('prices what the file holds once it lands', async () => {
    const dir = await scratch()
    const path = join(dir, 'session.jsonl')
    await copyFile(join(FIXTURES, 'probe-opus-5.jsonl'), path)
    const metered = await new TranscriptMeter(files, absPath(path)).read()
    expect(metered.kind === 'priced' && metered.dollars).toBeCloseTo(PROBE_DOLLARS, 8)
  })

  it('reports the model it has no rate for rather than pricing part of the file', async () => {
    const dir = await scratch()
    const path = join(dir, 'session.jsonl')
    await writeFile(
      path,
      `${JSON.stringify({
        type: 'assistant',
        uuid: 'u1',
        message: { id: 'msg_x', model: 'claude-opus-9', usage: { input_tokens: 10 } },
      })}\n`,
    )
    const metered = await new TranscriptMeter(files, absPath(path)).read()
    expect(metered.kind === 'unavailable' && metered.why).toBe(
      'no published rate for claude-opus-9',
    )
  })
})

describe('a transcript is read forward, and a line caught mid-write is left for the next poll', () => {
  it('counts only the calls whose lines are complete', async () => {
    const dir = await scratch()
    const path = join(dir, 'session.jsonl')
    const partial = ((await FOUR_RECORDS())[0] ?? '').slice(0, 40)
    await writeFile(path, `${await PROBE_RECORD()}\n${partial}`)
    const metered = await new TranscriptMeter(files, absPath(path)).read()
    expect(metered.kind === 'priced' && metered.calls).toBe(1)
  })

  it('counts the half-written record on the poll after it lands', async () => {
    const dir = await scratch()
    const path = join(dir, 'session.jsonl')
    const whole = (await FOUR_RECORDS())[0] ?? ''
    await writeFile(path, `${await PROBE_RECORD()}\n${whole.slice(0, 40)}`)
    const meter = new TranscriptMeter(files, absPath(path))
    await meter.read()
    await appendFile(path, `${whole.slice(40)}\n`)
    const metered = await meter.read()
    expect(metered.kind === 'priced' && metered.calls).toBe(2)
  })

  it('prices the whole file the same however the polls fell', async () => {
    const dir = await scratch()
    const path = join(dir, 'session.jsonl')
    const whole = (await FOUR_RECORDS())[0] ?? ''
    await writeFile(path, `${await PROBE_RECORD()}\n${whole.slice(0, 40)}`)
    const meter = new TranscriptMeter(files, absPath(path))
    await meter.read()
    await appendFile(path, `${whole.slice(40)}\n`)
    const metered = await meter.read()
    expect(metered.kind === 'priced' && metered.dollars).toBeCloseTo(
      PROBE_DOLLARS + CALL_DOLLARS,
      8,
    )
  })

  it('does not count a call twice when its records straddle two polls', async () => {
    const dir = await scratch()
    const path = join(dir, 'session.jsonl')
    const [first = '', second = '', third = '', fourth = ''] = await FOUR_RECORDS()
    await writeFile(path, `${first}\n${second}\n`)
    const meter = new TranscriptMeter(files, absPath(path))
    await meter.read()
    await appendFile(path, `${third}\n${fourth}\n`)
    const metered = await meter.read()
    expect(metered.kind === 'priced' && metered.dollars).toBeCloseTo(CALL_DOLLARS, 8)
  })

  it('keeps the largest output of a streamed call whose records straddle two polls', async () => {
    const dir = await scratch()
    const path = join(dir, 'session.jsonl')
    const [a = '', b = '', c = '', d = ''] = await fixtureLines('streamed-growing-output.jsonl')
    await writeFile(path, `${a}\n${b}\n`)
    const meter = new TranscriptMeter(files, absPath(path))
    await meter.read()
    await appendFile(path, `${c}\n${d}\n`)
    const metered = await meter.read()
    expect(metered.kind === 'priced' && [metered.calls, metered.tokens.outputTokens]).toEqual([
      1, 120,
    ])
  })

  it('answers the same figure when nothing was appended between polls', async () => {
    const dir = await scratch()
    const path = join(dir, 'session.jsonl')
    await copyFile(join(FIXTURES, 'probe-opus-5.jsonl'), path)
    const meter = new TranscriptMeter(files, absPath(path))
    await meter.read()
    const metered = await meter.read()
    expect(metered.kind === 'priced' && metered.dollars).toBeCloseTo(PROBE_DOLLARS, 8)
  })

  it('answers the token sums from the meter beside the dollars', async () => {
    const dir = await scratch()
    const path = join(dir, 'session.jsonl')
    await copyFile(join(FIXTURES, 'probe-opus-5.jsonl'), path)
    const metered = await new TranscriptMeter(files, absPath(path)).read()
    expect(metered.kind === 'priced' && metered.tokens).toEqual({
      inputTokens: 2,
      outputTokens: 4,
      cacheReadTokens: 0,
      cacheWrite5mTokens: 0,
      cacheWrite1hTokens: 39_829,
    })
  })
})
