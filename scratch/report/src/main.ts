import { homedir } from 'node:os'
import { basename, join } from 'node:path'
import { performance } from 'node:perf_hooks'

import {
  absPath,
  agyFirstCwds,
  agySummariesById,
  claudeLogPathOf,
  codexLogPathOf,
  EventTally,
  isRecord,
  PACKAGE_NAME,
  parseAgyLine,
  parseClaudeLine,
  parseCodexLine,
  readAgyHeadFile,
  readClaudeHeadFile,
  readCodexHeadFile,
  readLines,
  runnerOfFile,
  toolCategoryOf,
  type AbsPath,
  type FileAccess,
  type HeadFile,
  type LineOutcome,
  type RunnerKind,
  type ToolCategory,
} from 'agent-logs'
import { AGY_SUMMARIES_FILE, nodeFileAccess, readAgySummaries } from 'agent-logs/node'

import { agyTranscripts, readAgyHistory } from './agy-files.ts'
import { runDemoReport } from './demo.ts'
import { runOneRunReport, runRunsReport } from './runs.ts'
import { runIndexReport } from './scan.ts'
import { walkFiles } from './walk.ts'

interface CliArgs {
  readonly claude: string
  readonly codex: string
  readonly agy: string
  readonly tools: boolean
  readonly parse: boolean
  readonly runs: boolean
  readonly run: string | null
  readonly days: number
  readonly index: boolean
  readonly indexFile: string
  readonly full: boolean
  readonly html: boolean
  readonly htmlFile: string
}

interface RunnerReport {
  readonly runner: RunnerKind
  readonly logFiles: number
  readonly headsRead: number
  readonly headsUnread: number
  readonly subAgentHeads: number
  readonly elapsedMs: number
  readonly note?: string
  readonly detail?: string
}

function parseArgs(argv: readonly string[]): CliArgs {
  const home = homedir()
  let claude = join(home, '.claude', 'projects')
  let codex = join(home, '.codex', 'sessions')
  let agy = join(home, '.gemini', 'antigravity-cli')
  let tools = false
  let parse = false
  let runs = false
  let run: string | null = null
  let days = 30
  let index = false
  let indexFile = join(home, '.cache', 'runs-scratch', 'index.json')
  let full = false
  let html = false
  let htmlFile = join(home, '.cache', 'runs-scratch', 'report.html')

  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i]
    if (flag === '--tools') {
      tools = true
      continue
    }
    if (flag === '--parse') {
      parse = true
      continue
    }
    if (flag === '--runs') {
      runs = true
      continue
    }
    if (flag === '--index') {
      index = true
      continue
    }
    if (flag === '--full') {
      full = true
      continue
    }
    if (flag === '--html') {
      html = true
      continue
    }
    const value = argv[i + 1]
    if (value === undefined) continue
    if (flag === '--claude') {
      claude = value
      i += 1
    } else if (flag === '--codex') {
      codex = value
      i += 1
    } else if (flag === '--agy') {
      agy = value
      i += 1
    } else if (flag === '--run') {
      run = value
      i += 1
    } else if (flag === '--days') {
      days = Number(value)
      i += 1
    } else if (flag === '--index-file') {
      indexFile = value
      i += 1
    } else if (flag === '--html-file') {
      htmlFile = value
      i += 1
    }
  }

  return { claude, codex, agy, tools, parse, runs, run, days, index, indexFile, full, html, htmlFile }
}

async function mapBatched<T, R>(
  items: readonly T[],
  batchSize: number,
  fn: (item: T) => Promise<R>,
): Promise<readonly R[]> {
  const results: R[] = []
  for (let i = 0; i < items.length; i += batchSize) {
    const batch = items.slice(i, i + batchSize)
    results.push(...(await Promise.all(batch.map(fn))))
  }
  return results
}

function summarizeHeads(
  runner: RunnerKind,
  results: readonly HeadFile[],
  elapsedMs: number,
): RunnerReport {
  let headsRead = 0
  let headsUnread = 0
  let subAgentHeads = 0

  for (const result of results) {
    if (result.kind === 'head') {
      headsRead += 1
      if (result.head.lineage.kind === 'sub-agent') {
        subAgentHeads += 1
      }
    } else {
      headsUnread += 1
    }
  }

  return {
    runner,
    logFiles: results.length,
    headsRead,
    headsUnread,
    subAgentHeads,
    elapsedMs,
  }
}

async function scanClaude(files: FileAccess, claudeRoot: string): Promise<RunnerReport> {
  const start = performance.now()
  const root = absPath(claudeRoot)
  const walked = await walkFiles(files, root)
  const relatives = walked
    .map((entry) => entry.relative)
    .filter((rel) => claudeLogPathOf(rel) !== null)
  const results = await mapBatched(relatives, 16, (rel) => readClaudeHeadFile(files, root, rel))
  return summarizeHeads('claude_code', results, performance.now() - start)
}

async function scanCodex(files: FileAccess, codexRoot: string): Promise<RunnerReport> {
  const start = performance.now()
  const walked = await walkFiles(files, absPath(codexRoot))
  const rollouts = walked.map((entry) => entry.path).filter((file) => codexLogPathOf(file) !== null)
  const results = await mapBatched(rollouts, 16, (file) => readCodexHeadFile(files, file))
  return summarizeHeads('codex', results, performance.now() - start)
}

async function scanAgy(files: FileAccess, agyRoot: string): Promise<RunnerReport> {
  const start = performance.now()
  const root = absPath(agyRoot)
  const summaries = readAgySummaries(join(agyRoot, AGY_SUMMARIES_FILE))
  const rows = agySummariesById(summaries.kind === 'read' ? summaries.rows : [])
  const history = agyFirstCwds(await readAgyHistory(files, root))
  const transcripts = await agyTranscripts(files, root)
  const results = await mapBatched(transcripts, 16, (file) => readAgyHeadFile(files, file, rows, history))
  const report = summarizeHeads('agy', results, performance.now() - start)

  let withCwd = 0
  let subAgentsWithParent = 0
  let noRow = 0
  let noRowWithCwd = 0
  for (const result of results) {
    if (result.kind !== 'head') continue
    const head = result.head
    if (head.cwd.kind === 'read') withCwd += 1
    if (head.lineage.kind === 'sub-agent' && head.lineage.parent.kind === 'read') subAgentsWithParent += 1
    if (!rows.has(head.sessionId)) {
      noRow += 1
      if (head.cwd.kind === 'read') noRowWithCwd += 1
    }
  }
  const database =
    summaries.kind === 'read'
      ? `db_rows=${String(summaries.rows.length)}, db_rows_skipped=${String([...summaries.skipped.values()].reduce((a, b) => a + b, 0))}`
      : `db_unread (${summaries.why})`
  return {
    ...report,
    detail:
      `sessions_with_cwd=${String(withCwd)}, sub_agents_with_parent=${String(subAgentsWithParent)}, ` +
      `sessions_no_db_row=${String(noRow)}, no_db_row_cwd_from_history=${String(noRowWithCwd)}, ${database}`,
  }
}

const CODEX_CALL_TYPES: ReadonlySet<string> = new Set([
  'function_call',
  'custom_tool_call',
  'mcp_tool_call',
  'web_search_call',
])

function addToolCount(
  counts: Map<string, { readonly runner: RunnerKind; readonly rawToolName: string; count: number }>,
  runner: RunnerKind,
  rawToolName: string,
): void {
  const key = `${runner}\0${rawToolName}`
  const existing = counts.get(key)
  if (existing !== undefined) {
    existing.count += 1
  } else {
    counts.set(key, { runner, rawToolName, count: 1 })
  }
}

async function forEachJsonLine(
  files: FileAccess,
  filePath: AbsPath,
  onRecord: (record: Readonly<Record<string, unknown>>) => void,
): Promise<void> {
  for await (const chunk of readLines(files, filePath, 0)) {
    for (const line of chunk.lines) {
      if (line.trim().length === 0) continue
      let parsed: unknown
      try {
        parsed = JSON.parse(line)
      } catch {
        continue
      }
      if (isRecord(parsed)) {
        onRecord(parsed)
      }
    }
  }
}

async function scanToolsInFiles(
  files: FileAccess,
  filePaths: readonly AbsPath[],
  runner: RunnerKind,
  counts: Map<string, { readonly runner: RunnerKind; readonly rawToolName: string; count: number }>,
): Promise<void> {
  await mapBatched(filePaths, 16, async (filePath) => {
    await forEachJsonLine(files, filePath, (entry) => {
      if (runner === 'claude_code') {
        if (entry['type'] !== 'assistant') return
        const message = entry['message']
        if (!isRecord(message) || !Array.isArray(message['content'])) return
        for (const block of message['content']) {
          if (!isRecord(block)) continue
          const blockType = block['type']
          const name = block['name']
          if ((blockType === 'tool_use' || blockType === 'server_tool_use') && typeof name === 'string') {
            addToolCount(counts, runner, name)
          }
        }
        return
      }

      if (runner === 'codex') {
        if (entry['type'] !== 'response_item') return
        const payload = entry['payload']
        if (!isRecord(payload)) return
        const payloadType = payload['type']
        if (typeof payloadType !== 'string' || !CODEX_CALL_TYPES.has(payloadType)) return
        const name = payload['name']
        const rawToolName = typeof name === 'string' && name.length > 0 ? name : payloadType
        addToolCount(counts, runner, rawToolName)
        return
      }

      if (entry['type'] !== 'PLANNER_RESPONSE' || !Array.isArray(entry['tool_calls'])) return
      for (const call of entry['tool_calls']) {
        if (!isRecord(call)) continue
        const name = call['name']
        if (typeof name === 'string' && name.length > 0) {
          addToolCount(counts, runner, name)
        }
      }
    })
  })
}

async function runToolsReport(files: FileAccess, args: CliArgs): Promise<void> {
  const start = performance.now()
  const [claudeAll, codexAll, agyAll] = await Promise.all([
    walkFiles(files, absPath(args.claude)),
    walkFiles(files, absPath(args.codex)),
    walkFiles(files, absPath(args.agy)),
  ])

  const claudeFiles = claudeAll
    .filter((entry) => claudeLogPathOf(entry.relative) !== null)
    .map((entry) => entry.path)
  const codexFiles = codexAll
    .filter((entry) => codexLogPathOf(entry.path) !== null)
    .map((entry) => entry.path)
  const agyFiles = agyAll
    .filter((entry) => basename(entry.path) === 'transcript_full.jsonl')
    .map((entry) => entry.path)

  const counts = new Map<string, { readonly runner: RunnerKind; readonly rawToolName: string; count: number }>()
  await Promise.all([
    scanToolsInFiles(files, claudeFiles, 'claude_code', counts),
    scanToolsInFiles(files, codexFiles, 'codex', counts),
    scanToolsInFiles(files, agyFiles, 'agy', counts),
  ])

  const rows: {
    readonly runner: RunnerKind
    readonly rawToolName: string
    readonly category: ToolCategory
    readonly count: number
  }[] = []
  for (const item of counts.values()) {
    rows.push({
      runner: item.runner,
      rawToolName: item.rawToolName,
      category: toolCategoryOf(item.runner, item.rawToolName),
      count: item.count,
    })
  }
  rows.sort((a, b) => b.count - a.count || a.runner.localeCompare(b.runner) || a.rawToolName.localeCompare(b.rawToolName))

  let otherNameCount = 0
  let otherCallCount = 0
  let totalCalls = 0
  for (const row of rows) {
    totalCalls += row.count
    if (row.category === 'Other') {
      otherNameCount += 1
      otherCallCount += row.count
    }
  }

  const elapsedSecs = ((performance.now() - start) / 1000).toFixed(2)
  console.log(`${PACKAGE_NAME} scratch report --tools`)
  for (const row of rows) {
    console.log(`${row.runner}\t${row.category}\t${row.rawToolName}\t${String(row.count)}`)
  }
  console.log(
    `summary: distinct_tools=${String(rows.length)}, total_calls=${String(totalCalls)}, other_names=${String(otherNameCount)}, other_calls=${String(otherCallCount)}, elapsed=${elapsedSecs}s`,
  )
}

function formatReport(report: RunnerReport): string {
  const secs = (report.elapsedMs / 1000).toFixed(2)
  const base = `${report.runner}: log_files=${String(report.logFiles)}, heads_read=${String(report.headsRead)}, heads_unread=${String(report.headsUnread)}, sub_agent_heads=${String(report.subAgentHeads)}, elapsed=${secs}s`
  const detailed = report.detail === undefined ? base : `${base}\n  ${report.runner}: ${report.detail}`
  return report.note === undefined ? detailed : `${detailed} (${report.note})`
}

interface ParseRunnerReport {
  readonly runner: RunnerKind
  readonly files: number
  readonly bytes: number
  readonly lines: number
  readonly records: number
  readonly blanks: number
  readonly unknownTotal: number
  readonly topUnknownTypes: readonly (readonly [string, number])[]
  readonly malformedLines: number
  readonly elapsedMs: number
}

async function parseFileLines(
  files: FileAccess,
  filePath: AbsPath,
  parseLine: (line: string, lineNumber: number, tally: EventTally) => LineOutcome<unknown>,
  tally: EventTally,
): Promise<number> {
  const info = await files.stat(filePath)
  let lineNumber = 0
  for await (const chunk of readLines(files, filePath, 0)) {
    for (const line of chunk.lines) {
      lineNumber += 1
      parseLine(line, lineNumber, tally)
    }
  }
  return info?.sizeBytes ?? 0
}

async function parseRunnerFiles(
  files: FileAccess,
  runner: RunnerKind,
  filePaths: readonly AbsPath[],
  parseLine: (line: string, lineNumber: number, tally: EventTally) => LineOutcome<unknown>,
): Promise<ParseRunnerReport> {
  const start = performance.now()
  const tally = new EventTally()
  let bytes = 0
  for (const file of filePaths) {
    bytes += await parseFileLines(files, file, parseLine, tally)
  }
  const snap = tally.snapshot()
  let unknownTotal = 0
  for (const count of snap.unknownTypes.values()) unknownTotal += count
  const topUnknownTypes = [...snap.unknownTypes.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 10)
  return {
    runner,
    files: filePaths.length,
    bytes,
    lines: snap.lines,
    records: snap.records,
    blanks: snap.blanks,
    unknownTotal,
    topUnknownTypes,
    malformedLines: snap.malformedLines,
    elapsedMs: performance.now() - start,
  }
}

function formatParseReport(report: ParseRunnerReport): string {
  const secs = report.elapsedMs / 1000
  const mb = report.bytes / (1024 * 1024)
  const mbPerSec = secs > 0 ? mb / secs : 0
  const top =
    report.topUnknownTypes.length === 0
      ? 'none'
      : report.topUnknownTypes.map(([name, count]) => `${name}=${String(count)}`).join(', ')
  return [
    `${report.runner}: files=${String(report.files)}, lines=${String(report.lines)}, records=${String(report.records)}, blanks=${String(report.blanks)}, unknown_types=${String(report.unknownTotal)}, malformed=${String(report.malformedLines)}, size=${mb.toFixed(1)} MB, elapsed=${secs.toFixed(2)}s, speed=${mbPerSec.toFixed(1)} MB/s`,
    `  top_unknown_types: ${top}`,
  ].join('\n')
}

async function runParse(files: FileAccess, args: CliArgs): Promise<void> {
  const totalStart = performance.now()
  const [claudeAll, codexAll, agyAll] = await Promise.all([
    walkFiles(files, absPath(args.claude)),
    walkFiles(files, absPath(args.codex)),
    walkFiles(files, absPath(args.agy)),
  ])
  const claudeFiles = claudeAll
    .filter((entry) => claudeLogPathOf(entry.relative) !== null)
    .map((entry) => entry.path)
  const codexFiles = codexAll
    .filter((entry) => codexLogPathOf(entry.path) !== null)
    .map((entry) => entry.path)
  const agyFiles = agyAll
    .filter((entry) => runnerOfFile(entry.path, null) === 'agy')
    .map((entry) => entry.path)

  const reports = await Promise.all([
    parseRunnerFiles(files, 'claude_code', claudeFiles, parseClaudeLine),
    parseRunnerFiles(files, 'codex', codexFiles, parseCodexLine),
    parseRunnerFiles(files, 'agy', agyFiles, parseAgyLine),
  ])
  const totalSecs = ((performance.now() - totalStart) / 1000).toFixed(2)
  const totalBytes = reports.reduce((sum, r) => sum + r.bytes, 0)
  const totalMb = totalBytes / (1024 * 1024)
  const totalSpeed = Number(totalSecs) > 0 ? (totalMb / Number(totalSecs)).toFixed(1) : '0.0'

  console.log(`${PACKAGE_NAME} scratch report --parse`)
  for (const report of reports) {
    console.log(formatParseReport(report))
  }
  console.log(`total: size=${totalMb.toFixed(1)} MB, elapsed=${totalSecs}s, speed=${totalSpeed} MB/s`)
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2))
  const files = nodeFileAccess()
  if (args.tools) {
    await runToolsReport(files, args)
    return
  }
  if (args.parse) {
    await runParse(files, args)
    return
  }
  if (args.html) {
    await runDemoReport(files, args)
    return
  }
  if (args.index) {
    await runIndexReport(files, args)
    return
  }
  if (args.runs) {
    await runRunsReport(files, args, args.days)
    return
  }
  if (args.run !== null) {
    await runOneRunReport(files, args, args.run)
    return
  }

  const totalStart = performance.now()
  const reports = await Promise.all([
    scanClaude(files, args.claude),
    scanCodex(files, args.codex),
    scanAgy(files, args.agy),
  ])
  const totalSecs = ((performance.now() - totalStart) / 1000).toFixed(2)

  console.log(`${PACKAGE_NAME} scratch report`)
  for (const report of reports) {
    console.log(formatReport(report))
  }
  console.log(`total: elapsed=${totalSecs}s`)
}

await main()
