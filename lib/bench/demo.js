/**
 * `bench continuation --demo`: replay one cross-provider cut as a readable
 * timeline: which fake member streamed which part, where its socket was cut,
 * what the next member was asked to continue and what the harness finally got.
 */

import { runScenario } from './run.js'
import { demoScenario } from './scenario.js'

/**
 * @param {string} protocol
 * @returns {string}
 */
function protocolName(protocol) {
  return protocol === 'anthropic' ? 'anthropic-messages' : 'openai-chat'
}

/**
 * @param {any} request the fake's log entry
 * @param {number} number
 * @returns {string[]}
 */
function requestLines(request, number) {
  const lines = []
  const label = number > 0 ? `  request ${number + 1}  ` : '  request    '
  if (request.continuation) {
    lines.push(`${label}continuation of ${request.partial.length} shown characters: ${JSON.stringify(request.partial)}`)
  } else {
    lines.push(`${label}fresh request`)
  }
  if (request.sentThinking) lines.push(`  thinking   ${JSON.stringify(request.sentThinking)} (${request.sentThinking.length} chars${request.continuation ? ', dropped by the pool: a continuation\'s reasoning is not replayed' : ''})`)
  else if (request.thinking) lines.push('  thinking   none shown (the cut came first)')
  if (request.sentText) lines.push(`  text       ${JSON.stringify(request.sentText)} (${request.sentText.length} chars${request.overlap ? `; ${request.overlap} repeated at the seam` : ''})`)
  else lines.push('  text       none shown')
  if (request.sentToolCalls > 0) lines.push(`  tools      ${request.toolCalls.slice(0, request.sentToolCalls).join(', ')} (${request.sentToolCalls}/${request.toolCalls.length} whole)`)
  else if (request.toolCalls.length > 0) lines.push('  tools      none completed')
  else lines.push('  tools      none in the reference')
  if (request.status === 'cut') {
    const detail = request.cut?.point === 'before-first-byte'
      ? 'before the first byte'
      : request.cut?.chars !== undefined
        ? `after ${request.cut.chars} characters in the ${request.cut.point.replace(/^mid-/, '')} part`
        : request.cut?.toolIndex !== undefined
          ? `inside the JSON of tool call ${request.cut.toolIndex + 1}`
          : `at ${request.cut?.point}`
    lines.push(`  cut        ${detail}: socket destroyed, no terminal event`)
  } else {
    lines.push('  cut        none: the member finished')
  }
  return lines
}

/**
 * Format one demo run. The run must have been produced with the unthrottle
 * arm, because the timeline is about what the pool continued.
 * @param {any} run from runScenario
 * @returns {string}
 */
export function formatDemo(run) {
  const scenario = run.scenario
  const result = run.results.unthrottle
  const lines = [
    `continuation bench demo: cut ${scenario.cutPoint}, pair ${scenario.pair.map(protocolName).join(' -> ')}, seed ${scenario.seed}`,
    `reference: thinking (${scenario.reference.thinking.length} chars), text (${scenario.reference.text.length} chars), ${scenario.reference.toolCalls.length} tool calls`,
    ''
  ]
  const logs = run.logs.unthrottle || []
  logs.forEach((memberLog, index) => {
    const entry = scenario.members.find(member => member.id === memberLog.member)
    lines.push(`member ${index + 1}  ${memberLog.member}  ${protocolName(entry?.protocol || 'anthropic')}`)
    if (!memberLog.requests || memberLog.requests.length === 0) {
      lines.push('  not called')
    } else {
      for (const request of memberLog.requests) lines.push(...requestLines(request, memberLog.requests.indexOf(request)))
    }
    lines.push('')
  })
  const calls = result.toolCalls
  lines.push(`result     ${result.completed ? 'completed' : 'lost'} (finish ${result.finish})`)
  lines.push(`answer     ${JSON.stringify(result.text)} (${result.text.length} chars)`)
  lines.push(`checks     tool calls ${calls.whole}/${calls.expected} whole, ${calls.duplicates} duplicate, ${result.deferredCalls || 0} deferred, ${calls.half} half; +${result.duplicatedChars} duplicated, ${result.missingChars} missing; reasoning leak: ${result.reasoningLeak ? 'YES' : 'no'}`)
  return lines.join('\n').trimEnd()
}

/**
 * Run and format the fixed demo scenario.
 * @returns {Promise<string>}
 */
export async function runDemo() {
  const run = await runScenario(demoScenario(), ['unthrottle'])
  return formatDemo(run)
}
