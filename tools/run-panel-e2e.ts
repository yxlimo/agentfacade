import { spawn } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

// 跑面板 E2E 时把冗长的 list reporter 输出收进日志：成功只打印一行汇总，
// 失败只打印失败用例与异常内容（仍然保留原始 report.json / junit.xml 供排查）。
const root = fileURLToPath(new URL('..', import.meta.url))
const e2eDir = join(root, 'e2e')
const reportPath = join(e2eDir, '.e2e', 'report.json')
const extraArgs = process.argv.slice(2)

// 本地禁止全量跑：几百条串行要二十分钟，只跑受影响的定向用例；全量交给 CI。
// 过滤条件：--grep（含 --grep=）或一个位置参数（测试文件）。
const hasFilter = (() => {
  for (let i = 0; i < extraArgs.length; i += 1) {
    const arg = extraArgs[i]!
    if (arg === '--grep' || arg.startsWith('--grep=')) return true
    if (arg === '--') return i + 1 < extraArgs.length
    if (!arg.startsWith('-')) return true
    if (arg === '--reporter' || arg === '--output') i += 1
  }
  return false
})()
if (!hasFilter && process.env.CI !== 'true') {
  console.error(
    '禁止本地跑全量面板 E2E：请带测试文件或 --grep 只跑受影响的定向用例，全量交给 CI。\n' +
      '例：mise run test:panel:e2e -- tests/panel-models.e2e.ts\n' +
      '    mise run test:panel:e2e -- --grep "模型"',
  )
  process.exit(1)
}

type Summary = {
  discovered?: number
  selected?: number
  executed?: number
  passed?: number
  failed?: number
  skipped?: number
}

type ReportResult = {
  selected?: boolean
  status?: string
  file?: string
  titlePath?: string[]
  attempts?: Array<{
    error?: unknown
    failure?: unknown
    result?: { error?: unknown }
  }>
}

type Report = {
  run?: {
    summary?: Summary
    results?: ReportResult[]
  }
}

function readReport(): Report | null {
  try {
    if (!existsSync(reportPath)) return null
    return JSON.parse(readFileSync(reportPath, 'utf8')) as Report
  } catch {
    return null
  }
}

function summaryLine(summary: Summary | undefined): string | null {
  if (!summary) return null
  const parts: string[] = []
  if (summary.executed !== undefined) parts.push(`执行 ${summary.executed}`)
  if (summary.passed !== undefined) parts.push(`通过 ${summary.passed}`)
  if (summary.failed !== undefined) parts.push(`失败 ${summary.failed}`)
  if (summary.skipped !== undefined) parts.push(`跳过 ${summary.skipped}`)
  return parts.length > 0 ? `面板 E2E：${parts.join('，')}` : null
}

function printFailures(report: Report | null): void {
  const run = report?.run
  if (!run) return
  const summary = summaryLine(run.summary)
  if (summary) console.log(summary)
  for (const result of run.results ?? []) {
    if (!result.selected) continue
    if (result.status === 'passed' || result.status === 'skipped') continue
    const title = (result.titlePath ?? []).join(' › ')
    console.log(`✗ ${result.file ?? ''}${title ? ` :: ${title}` : ''} [${result.status ?? 'failed'}]`)
    for (const attempt of result.attempts ?? []) {
      const err = attempt.error ?? attempt.failure ?? attempt.result?.error
      if (!err) continue
      const text = typeof err === 'string' ? err : JSON.stringify(err)
      console.log(text.length > 2000 ? `${text.slice(0, 2000)}…` : text)
    }
  }
}

function printAbnormalLog(output: string): void {
  const lines = output
    .split(/\r?\n/)
    .filter((line) => {
      const trimmed = line.trim()
      if (!trimmed) return false
      // 成功用例逐条罗列的行不打印；失败详情与汇总都在其余行里。
      if (/^✓\s/.test(trimmed)) return false
      return true
    })
  if (lines.length === 0) return
  const shown = lines.length > 200 ? lines.slice(-200) : lines
  if (lines.length > shown.length) console.log(`（前面省略 ${lines.length - shown.length} 行）`)
  console.log(shown.join('\n'))
}

const child = spawn(
  'pnpm',
  ['exec', 'e2e', 'run', '--reporter', 'list,junit', ...extraArgs],
  {
    cwd: e2eDir,
    env: { ...process.env, E2E_TELEMETRY_DISABLED: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  },
)

let captured = ''
child.stdout?.on('data', (chunk: Buffer) => {
  captured += chunk.toString()
})
child.stderr?.on('data', (chunk: Buffer) => {
  captured += chunk.toString()
})

child.on('error', (err) => {
  console.error(`面板 E2E 无法启动：${err.message}`)
  process.exitCode = 1
})

child.on('close', (code) => {
  const report = readReport()
  if (code === 0) {
    const summary = summaryLine(report?.run?.summary)
    console.log(summary ?? '面板 E2E 通过')
    return
  }
  printFailures(report)
  printAbnormalLog(captured)
  process.exitCode = code ?? 1
})
