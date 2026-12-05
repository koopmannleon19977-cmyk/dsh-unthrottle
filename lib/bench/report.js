/**
 * The continuation bench report: one deterministic markdown table per arm and
 * cut point, plus the same numbers as a JSON document.
 *
 * Nothing in the report depends on wall-clock time, a port or an iteration
 * order; a fixed seed set therefore produces byte-identical markdown and JSON.
 */

import { ARMS, CUT_POINTS } from './scenario.js'

/** The report format version; a consumer can reject a newer document. */
export const REPORT_VERSION = 1

/**
 * @param {number} value
 * @returns {string}
 */
function percent(value) {
  return `${Math.round(value * 10) / 10}%`
}

/**
 * @returns {any}
 */
function emptyRow() {
  return {
    runs: 0,
    completed: 0,
    lost: 0,
    duplicatedChars: 0,
    missingChars: 0,
    expectedCalls: 0,
    shownCalls: 0,
    wholeCalls: 0,
    duplicateCalls: 0,
    deferredCalls: 0,
    halfCalls: 0,
    unexpectedCalls: 0,
    reasoningLeaks: 0,
    costedRuns: 0,
    requests: 0,
    estimatedShare: 0,
    rescueShare: 0,
    repairRuns: 0,
    repairRequests: 0,
    repairedCalls: 0,
    repairFailures: 0
  }
}

/**
 * @param {any} row
 * @param {any} result
 */
function addRun(row, result) {
  row.runs += 1
  if (result.completed) row.completed += 1
  if (result.lost) row.lost += 1
  row.duplicatedChars += result.duplicatedChars
  row.missingChars += result.missingChars
  row.expectedCalls += result.toolCalls.expected
  row.shownCalls += result.shownCalls ?? result.toolCalls.whole
  row.wholeCalls += result.toolCalls.whole
  row.duplicateCalls += result.toolCalls.duplicates
  row.deferredCalls += result.deferredCalls || 0
  row.halfCalls += result.toolCalls.half
  row.unexpectedCalls += result.toolCalls.unexpected || 0
  if (result.reasoningLeak) row.reasoningLeaks += 1
  if (typeof result.estimatedShare === 'number') {
    row.costedRuns += 1
    row.requests += result.requests || 0
    row.estimatedShare += result.estimatedShare
    row.rescueShare += result.rescueShare || 0
  }
  if (typeof result.repairedCalls === 'number') {
    row.repairRuns += 1
    row.repairRequests += result.repairRequests || 0
    row.repairedCalls += result.repairedCalls
    row.repairFailures += result.repairFailures || 0
  }
}

/**
 * @param {any} row
 * @returns {any}
 */
function finishRow(row) {
  const { costedRuns, requests, estimatedShare, rescueShare, repairRuns, repairRequests, repairedCalls, repairFailures, ...rest } = row
  // Shares are averaged per costed run and kept as percent of the window.
  const pct = (/** @type {number} */ value) => Math.round((value / costedRuns) * 100 * 1e6) / 1e6
  return {
    ...rest,
    completedPct: row.runs > 0 ? Math.round((row.completed / row.runs) * 1000) / 10 : 0,
    ...(costedRuns > 0
      ? { requestsPerRun: Math.round((requests / costedRuns) * 100) / 100, planPctPerRun: pct(estimatedShare), rescuePctPerRun: pct(rescueShare) }
      : {}),
    ...(repairRuns > 0 ? { repairRequests, repairedCalls, repairFailures } : {})
  }
}

/**
 * Group the per-scenario results into arm x cut point rows plus an `all` row
 * per arm.
 *
 * @param {Array<{ scenario: any, results: Record<string, any> }>} results
 * @param {{ seeds?: number, cutPoints?: readonly string[], arms?: readonly string[] }} [options]
 * @returns {any}
 */
export function buildReport(results, options = {}) {
  const seeds = options.seeds ?? 20
  const cutPoints = options.cutPoints ?? CUT_POINTS
  const arms = options.arms ?? ARMS
  /** @type {Record<string, Record<string, any>>} */
  const summary = {}
  for (const arm of arms) {
    summary[arm] = {}
    for (const cutPoint of cutPoints) summary[arm][cutPoint] = emptyRow()
    summary[arm].all = emptyRow()
  }
  for (const entry of results) {
    const cutPoint = entry.scenario.cutPoint
    for (const arm of arms) {
      const result = entry.results[arm]
      if (!result) continue
      const row = summary[arm][cutPoint]
      if (!row) continue
      addRun(row, result)
      addRun(summary[arm].all, result)
    }
  }
  for (const arm of arms) {
    for (const cutPoint of cutPoints) summary[arm][cutPoint] = finishRow(summary[arm][cutPoint])
    summary[arm].all = finishRow(summary[arm].all)
  }
  const first = results[0]?.scenario
  const pairs = new Set(results.map(entry => (entry.scenario.pair || []).join('>'))).size
  return {
    version: REPORT_VERSION,
    command: 'bench continuation',
    seeds,
    scenarioCount: results.length,
    pairCount: pairs,
    cutPoints: [...cutPoints],
    arms: [...arms],
    reference: first?.reference ?? {
      thinking: '',
      text: '',
      toolCalls: []
    },
    summary,
    results
  }
}

const ARM_TITLE = Object.freeze({
  unthrottle: 'unthrottle (pool.continuation on)',
  'plain-failover': 'plain failover (pool.continuation: false)',
  'text-only': 'text-only emulation (continue only when the cut left text)'
})

/**
 * One markdown table row.
 * @param {string} label
 * @param {any} row
 * @returns {string}
 */
function tableRow(label, row) {
  const tools = `${row.shownCalls}/${row.expectedCalls}${row.duplicateCalls ? ` (${row.duplicateCalls} duplicate)` : ''}${row.unexpectedCalls ? ` (${row.unexpectedCalls} unexpected)` : ''}`
  return `| ${label} | ${row.runs} | ${row.completed} (${percent(row.completedPct)}) | ${row.lost} | ${row.duplicatedChars} | ${row.missingChars} | ${tools} | ${row.deferredCalls} | ${row.halfCalls} | ${row.reasoningLeaks} |`
}

/**
 * The readable report. Rows with no run (a filtered test matrix) are skipped,
 * so a partial report still reads correctly.
 *
 * @param {any} report from buildReport
 * @returns {string}
 */
export function renderMarkdown(report) {
  const lines = [
    '# Continuation bench',
    '',
    `${report.scenarioCount} scenarios (${report.seeds} seed(s) x ${report.cutPoints.length} cut point(s) x ${report.pairCount} member pair(s)), ${report.scenarioCount * report.arms.length} arm runs (${report.arms.length} per scenario).`,
    `Reference: thinking (${report.reference.thinking.length} chars), text (${report.reference.text.length} chars), ${report.reference.toolCalls.length} tool calls.`,
    '',
    'A run is completed when the turn ends with a normal finish (`stop` or `tool-calls`) and lost when the failure reaches the harness. Duplicated and missing characters are measured against the reference text; tool calls are counted as shown against the reference, and a call shown twice is a duplicate. Deferred calls are reference calls the step did not show because it ended early with whole tool calls and no half call; the model re-issues them in the next step, so a run with deferred calls and no half call is completed and intact. Half calls are tool-call blocks the harness saw without a whole, valid call; reasoning leaks are runs where more than one member\'s reasoning reached the harness.',
    ''
  ]
  for (const arm of report.arms) {
    const rows = report.cutPoints.map(cutPoint => ({ cutPoint, row: report.summary[arm][cutPoint] })).filter(entry => entry.row.runs > 0)
    if (rows.length === 0) continue
    lines.push(`## ${ARM_TITLE[arm] || arm}`, '')
    lines.push('| Cut point | Runs | Completed | Lost | Dup chars | Missing chars | Tool calls | Deferred calls | Half calls | Reasoning leaks |')
    lines.push('|---|---|---|---|---|---|---|---|---|---|')
    for (const { cutPoint, row } of rows) lines.push(tableRow(cutPoint, row))
    if (rows.length > 1) lines.push(tableRow('**all**', report.summary[arm].all))
    lines.push('')
  }
  const repairing = report.arms.filter((/** @type {string} */ arm) => report.summary[arm].all.repairedCalls !== undefined)
  if (repairing.length > 0) {
    lines.push('## Half-JSON repair', '')
    lines.push('A cut inside a tool call\'s JSON. A repaired call reached the harness whole without a continuation: closed as it stood, or regenerated by the next member and checked against the schema and the part that was already complete. A failure is a regeneration that did not end in a whole call. Only read-only tools are repaired by default.', '')
    lines.push('| Arm | Runs | Repaired calls | Repair failures | Regeneration requests |')
    lines.push('|---|---|---|---|---|')
    for (const arm of repairing) {
      const all = report.summary[arm].all
      lines.push(`| ${arm} | ${all.runs} | ${all.repairedCalls} | ${all.repairFailures} | ${all.repairRequests} |`)
    }
    lines.push('')
  }
  const costed = report.arms.filter((/** @type {string} */ arm) => report.summary[arm].all.planPctPerRun !== undefined)
  if (costed.length > 0) {
    lines.push('## Plan cost (fictional meter)', '')
    lines.push('Every request of a run priced with a fictional meter (0.5 USD of list price per percent of the window, 3 USD per million input tokens, output at five times input): the bench prompt plus a continuation\'s partial answer, and the characters each member streamed. Rescue is every request after the first. The numbers compare arms; they are no measurement of a real plan.', '')
    lines.push('| Arm | Runs | Plan % per run | Rescue % per run | Requests per run |')
    lines.push('|---|---|---|---|---|')
    for (const arm of costed) {
      const all = report.summary[arm].all
      lines.push(`| ${arm} | ${all.runs} | ${all.planPctPerRun.toFixed(4)}% | ${all.rescuePctPerRun.toFixed(4)}% | ${all.requestsPerRun} |`)
    }
    lines.push('')
  }
  return `${lines.join('\n').trimEnd()}\n`
}

/**
 * The JSON document of a report. The per-scenario results are included, so a
 * reader can find the exact cut and seed behind a table cell.
 * @param {any} report
 * @returns {string}
 */
export function renderJson(report) {
  return JSON.stringify(report, null, 2)
}
