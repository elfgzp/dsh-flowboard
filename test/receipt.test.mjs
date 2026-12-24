/**
 * Tests for the receipt contract and the run-token binding.
 *
 * Run with: node --test test/
 *
 * Zero dependencies: the tool's `execute` is exercised through a fake
 * execution context that mimics the host's `ToolRunContext` shape
 * (`execution.agent.session.deriveMessages()`), so the tests need no DSH
 * runtime.
 */

import assert from 'node:assert/strict'
import test from 'node:test'

import {
  RECEIPT_CODES,
  REPORT_PARAMETERS,
  REPORT_TOOL_NAME,
  createReportTool,
  validateReceipt,
} from '../src/lib/receipt.js'
import { bindFromSessionEvent, extractText, parseRunToken } from '../src/lib/bindings.js'

/**
 * Build a fake message.
 *
 * @param {string} role - the message role
 * @param {string} text - the message text
 * @returns {object} the message
 */
function message(role, text) {
  return { role, content: [{ type: 'text', text }], source: { kind: 'user' } }
}

/**
 * Build a fake session whose derived messages are fixed.
 *
 * @param {string} id - the session id
 * @param {unknown[]} messages - the derived messages
 * @returns {object} the fake session
 */
function session(id, messages) {
  return { id, deriveMessages: () => messages }
}

/**
 * Build a fake execution context.
 *
 * @param {string | undefined} sessionId - the session id, or undefined for no agent
 * @param {unknown[]} messages - the derived messages
 * @returns {object} the fake execution
 */
function execution(sessionId, messages) {
  if (sessionId === undefined) return { agent: undefined }
  return { agent: { id: sessionId, session: session(sessionId, messages) } }
}

const TOKEN = 'fb-0123456789abcdef'
const PROMPT = `Do the step work.\n\nflowboard-run: ${TOKEN}\n`

// ─── token parsing ───────────────────────────────────────────────────────────

test('parseRunToken finds the token in a user prompt', () => {
  assert.equal(parseRunToken([message('user', PROMPT)]), TOKEN)
})

test('parseRunToken accepts the token format the store mints', () => {
  // `newRunToken()` in the store produces `fb-` plus 16 hex characters.
  const minted = 'fb-1a2b3c4d5e6f7081'
  assert.equal(
    parseRunToken([message('user', `flowboard-run: ${minted}`)]),
    minted,
  )
})

test('parseRunToken returns null when no marker is present', () => {
  assert.equal(parseRunToken([message('user', 'just do the work')]), null)
})

test('parseRunToken returns null for an empty message list', () => {
  assert.equal(parseRunToken([]), null)
})

test('parseRunToken takes the first marker when several are present', () => {
  const first = 'fb-aaaaaaaaaaaaaaaa'
  const second = 'fb-bbbbbbbbbbbbbbbb'
  const messages = [
    message('user', `step one\n\nflowboard-run: ${first}\n`),
    message('user', `step two\n\nflowboard-run: ${second}\n`),
  ]
  assert.equal(parseRunToken(messages), first)
})

test('parseRunToken accepts the full-width colon spelling', () => {
  assert.equal(parseRunToken([message('user', `flowboard-run：${TOKEN}`)]), TOKEN)
})

test('parseRunToken ignores markers in model-authored messages', () => {
  const messages = [message('assistant', `flowboard-run: ${TOKEN}`)]
  assert.equal(parseRunToken(messages), null)
})

test('parseRunToken tolerates malformed input', () => {
  assert.equal(parseRunToken(undefined), null)
  assert.equal(parseRunToken(null), null)
  assert.equal(parseRunToken('not a list'), null)
  assert.equal(parseRunToken([null, 42, {}]), null)
})

test('extractText reads only text blocks', () => {
  const content = [
    { type: 'text', text: 'a' },
    { type: 'image', image: 'x' },
    { type: 'text', text: 'b' },
    { type: 'tool-call', name: 't' },
  ]
  assert.equal(extractText(content), 'ab')
  assert.equal(extractText(undefined), '')
})

// ─── receipt validation ──────────────────────────────────────────────────────

test('validateReceipt accepts a passed receipt', () => {
  const result = validateReceipt({ verdict: 'passed', summary: 'all green' })
  assert.equal(result.ok, true)
  assert.equal(result.receipt.verdict, 'passed')
  assert.equal(result.receipt.failure_kind, undefined)
  assert.deepEqual(result.receipt.failed_cases, [])
})

test('validateReceipt rejects a missing summary', () => {
  const result = validateReceipt({ verdict: 'passed' })
  assert.equal(result.ok, false)
})

test('validateReceipt rejects an empty summary', () => {
  const result = validateReceipt({ verdict: 'passed', summary: '   ' })
  assert.equal(result.ok, false)
})

test('validateReceipt rejects a passed receipt that lists failed cases', () => {
  const result = validateReceipt({
    verdict: 'passed',
    summary: 'looks fine',
    failed_cases: ['case-1'],
  })
  assert.equal(result.ok, false)
})

test('validateReceipt records a failed receipt without a kind as unknown', () => {
  const result = validateReceipt({ verdict: 'failed', summary: 'it broke' })
  assert.equal(result.ok, true)
  assert.equal(result.receipt.failure_kind, 'unknown')
})

test('validateReceipt keeps an explicit failure kind', () => {
  const result = validateReceipt({
    verdict: 'failed',
    failure_kind: 'product',
    summary: 'it broke',
    failed_cases: ['case-1'],
  })
  assert.equal(result.ok, true)
  assert.equal(result.receipt.failure_kind, 'product')
  assert.deepEqual(result.receipt.failed_cases, ['case-1'])
})

test('validateReceipt rejects an unknown verdict', () => {
  assert.equal(validateReceipt({ verdict: 'maybe', summary: 'x' }).ok, false)
})

test('validateReceipt rejects a receipt that names a flow or a step', () => {
  assert.equal(validateReceipt({ verdict: 'passed', summary: 'x', flow_id: 'f1' }).ok, false)
  assert.equal(validateReceipt({ verdict: 'passed', summary: 'x', step: 'review' }).ok, false)
})

test('a receipt naming a flow or a step does not claim the token', async () => {
  const pendingRuns = { [TOKEN]: { flowId: 'flow-1', step: 'review', round: 1 } }
  const tool = createReportTool({ getPendingRuns: () => pendingRuns })
  const rejected = await tool.execute(
    { verdict: 'passed', summary: 'ok', flow_id: 'flow-1' },
    execution('session-a', [message('user', PROMPT)]),
  )
  assert.equal(rejected.ok, false)
  assert.equal(rejected.code, RECEIPT_CODES.INVALID_RECEIPT)
  assert.equal(pendingRuns[TOKEN].sessionId, undefined)
  assert.equal(pendingRuns[TOKEN].receipt, undefined)
})

// ─── the tool ────────────────────────────────────────────────────────────────

test('the tool is named flowboard_report', () => {
  assert.equal(REPORT_TOOL_NAME, 'flowboard_report')
})

test('the tool parameters reject flow_id and step', () => {
  assert.equal(REPORT_PARAMETERS.additionalProperties, false)
  assert.equal(Object.hasOwn(REPORT_PARAMETERS.properties, 'flow_id'), false)
  assert.equal(Object.hasOwn(REPORT_PARAMETERS.properties, 'step'), false)
})

test('the tool parameters require verdict and summary', () => {
  assert.deepEqual(REPORT_PARAMETERS.required, ['verdict', 'summary'])
})

test('a receipt without a run token is unbound', async () => {
  const pendingRuns = {}
  const tool = createReportTool({ getPendingRuns: () => pendingRuns })
  const result = await tool.execute(
    { verdict: 'passed', summary: 'ok' },
    execution('session-a', [message('user', 'no marker here')]),
  )
  assert.equal(result.ok, false)
  assert.equal(result.code, RECEIPT_CODES.UNBOUND_SESSION)
  assert.deepEqual(Object.keys(pendingRuns), [])
})

test('a receipt with an unknown run token is unbound', async () => {
  const tool = createReportTool({ getPendingRuns: () => ({}) })
  const result = await tool.execute(
    { verdict: 'passed', summary: 'ok' },
    execution('session-a', [message('user', PROMPT)]),
  )
  assert.equal(result.ok, false)
  assert.equal(result.code, RECEIPT_CODES.UNBOUND_SESSION)
})

test('the first successful receipt binds the token and records it', async () => {
  const pendingRuns = { [TOKEN]: { flowId: 'flow-1', step: 'review', round: 2 } }
  const receipts = {}
  const tool = createReportTool({
    getPendingRuns: () => pendingRuns,
    getReceipts: () => receipts,
  })
  const result = await tool.execute(
    { verdict: 'passed', summary: 'ok' },
    execution('session-a', [message('user', PROMPT)]),
  )
  assert.equal(result.ok, true)
  assert.equal(result.flowId, 'flow-1')
  assert.equal(result.step, 'review')
  assert.equal(result.round, 2)
  assert.equal(pendingRuns[TOKEN].sessionId, 'session-a')
  assert.equal(pendingRuns[TOKEN].receipt.verdict, 'passed')
  assert.equal(receipts[TOKEN].verdict, 'passed')
})

test('a receipt already in the receipts map is refused as run-claimed', async () => {
  const pendingRuns = { [TOKEN]: { flowId: 'flow-1', step: 'review', round: 2 } }
  const receipts = { [TOKEN]: { verdict: 'passed', summary: 'earlier' } }
  const tool = createReportTool({
    getPendingRuns: () => pendingRuns,
    getReceipts: () => receipts,
  })
  const result = await tool.execute(
    { verdict: 'passed', summary: 'ok' },
    execution('session-a', [message('user', PROMPT)]),
  )
  assert.equal(result.ok, false)
  assert.equal(result.code, RECEIPT_CODES.RUN_CLAIMED)
  assert.equal(pendingRuns[TOKEN].sessionId, undefined)
})

test('a second receipt on the same token is refused as run-claimed', async () => {
  const pendingRuns = { [TOKEN]: { flowId: 'flow-1', step: 'review', round: 1 } }
  const tool = createReportTool({ getPendingRuns: () => pendingRuns })
  const first = await tool.execute(
    { verdict: 'passed', summary: 'ok' },
    execution('session-a', [message('user', PROMPT)]),
  )
  assert.equal(first.ok, true)

  const second = await tool.execute(
    { verdict: 'passed', summary: 'again' },
    execution('session-a', [message('user', PROMPT)]),
  )
  assert.equal(second.ok, false)
  assert.equal(second.code, RECEIPT_CODES.RUN_CLAIMED)
})

test('a receipt from another session on a claimed token is refused', async () => {
  const pendingRuns = { [TOKEN]: { flowId: 'flow-1', step: 'review', round: 1 } }
  const tool = createReportTool({ getPendingRuns: () => pendingRuns })
  const first = await tool.execute(
    { verdict: 'passed', summary: 'ok' },
    execution('session-a', [message('user', PROMPT)]),
  )
  assert.equal(first.ok, true)

  const other = await tool.execute(
    { verdict: 'passed', summary: 'not yours' },
    execution('session-b', [message('user', PROMPT)]),
  )
  assert.equal(other.ok, false)
  assert.equal(other.code, RECEIPT_CODES.RUN_CLAIMED)
  assert.equal(pendingRuns[TOKEN].sessionId, 'session-a')
})

test('an invalid receipt does not claim the token', async () => {
  const pendingRuns = { [TOKEN]: { flowId: 'flow-1', step: 'review', round: 1 } }
  const tool = createReportTool({ getPendingRuns: () => pendingRuns })
  const rejected = await tool.execute(
    { verdict: 'passed', summary: 'ok', failed_cases: ['case-1'] },
    execution('session-a', [message('user', PROMPT)]),
  )
  assert.equal(rejected.ok, false)
  assert.equal(rejected.code, RECEIPT_CODES.INVALID_RECEIPT)
  assert.equal(pendingRuns[TOKEN].sessionId, undefined)
  assert.equal(pendingRuns[TOKEN].receipt, undefined)

  const accepted = await tool.execute(
    { verdict: 'passed', summary: 'ok' },
    execution('session-a', [message('user', PROMPT)]),
  )
  assert.equal(accepted.ok, true)
})

test('a failed receipt without a kind is recorded as unknown', async () => {
  const pendingRuns = { [TOKEN]: { flowId: 'flow-1', step: 'review', round: 1 } }
  const tool = createReportTool({ getPendingRuns: () => pendingRuns })
  const result = await tool.execute(
    { verdict: 'failed', summary: 'it broke' },
    execution('session-a', [message('user', PROMPT)]),
  )
  assert.equal(result.ok, true)
  assert.equal(result.failure_kind, 'unknown')
  assert.equal(pendingRuns[TOKEN].receipt.failure_kind, 'unknown')
})

test('the tool calls back with the binding', async () => {
  const seen = []
  const pendingRuns = { [TOKEN]: { flowId: 'flow-1', step: 'review', round: 3 } }
  const tool = createReportTool({
    getPendingRuns: () => pendingRuns,
    onReceipt: (entry) => seen.push(entry),
  })
  await tool.execute(
    { verdict: 'failed', failure_kind: 'test', summary: 'boom', failed_cases: ['c1'] },
    execution('session-a', [message('user', PROMPT)]),
  )
  assert.equal(seen.length, 1)
  assert.equal(seen[0].token, TOKEN)
  assert.equal(seen[0].flowId, 'flow-1')
  assert.equal(seen[0].step, 'review')
  assert.equal(seen[0].round, 3)
  assert.equal(seen[0].sessionId, 'session-a')
  assert.deepEqual(seen[0].receipt.failed_cases, ['c1'])
})

test('the tool refuses to run without a session', async () => {
  const tool = createReportTool({ getPendingRuns: () => ({}) })
  const result = await tool.execute({ verdict: 'passed', summary: 'ok' }, execution(undefined, []))
  assert.equal(result.ok, false)
  assert.equal(result.code, RECEIPT_CODES.UNBOUND_SESSION)
})

test('every tool result survives a lossless JSON round trip', async () => {
  // The host snapshots a tool result as lossless JSON: a single `undefined`
  // property makes the whole snapshot fail and the call errors out. A live
  // probe on DSH 0.3.0-rc.2 caught exactly that on the success path, so the
  // contract is locked here.
  const pendingRuns = { [TOKEN]: { flowId: 'flow-1', step: 'review', round: 1 } }
  const receipts = {}
  const tool = createReportTool({
    getPendingRuns: () => pendingRuns,
    getReceipts: () => receipts,
  })

  const passed = await tool.execute(
    { verdict: 'passed', summary: 'ok' },
    execution('session-a', [message('user', PROMPT)]),
  )
  assert.equal(passed.ok, true)
  assert.equal(JSON.stringify(passed), JSON.stringify(JSON.parse(JSON.stringify(passed))))
  assert.deepEqual(Object.values(passed).filter((v) => v === undefined), [])

  const failed = await tool.execute(
    { verdict: 'failed', summary: 'boom' },
    execution('session-b', [message('user', `flowboard-run: ${'fb-1111111111111111'}`)]),
  )
  assert.equal(failed.ok, false)
  assert.deepEqual(Object.values(failed).filter((v) => v === undefined), [])
})

test('the recorded receipt carries no undefined field', async () => {
  const pendingRuns = { [TOKEN]: { flowId: 'flow-1', step: 'review', round: 1 } }
  const receipts = {}
  const tool = createReportTool({
    getPendingRuns: () => pendingRuns,
    getReceipts: () => receipts,
  })
  await tool.execute(
    { verdict: 'passed', summary: 'ok' },
    execution('session-a', [message('user', PROMPT)]),
  )
  assert.deepEqual(
    Object.values(pendingRuns[TOKEN].receipt).filter((v) => v === undefined),
    [],
  )
  assert.deepEqual(Object.values(receipts[TOKEN]).filter((v) => v === undefined), [])
})

// ─── early binding ───────────────────────────────────────────────────────────

test('early binding records the session of an admitted prompt', () => {
  const pendingRuns = { [TOKEN]: { flowId: 'flow-1', step: 'review', round: 1 } }
  const binding = bindFromSessionEvent(
    { type: 'user/message', data: { content: [{ type: 'text', text: PROMPT }] } },
    pendingRuns,
    'session-a',
  )
  assert.equal(binding.token, TOKEN)
  assert.equal(pendingRuns[TOKEN].sessionId, 'session-a')
})

test('early binding is a no-op when nothing is pending', () => {
  const binding = bindFromSessionEvent(
    { type: 'user/message', data: { content: [{ type: 'text', text: PROMPT }] } },
    {},
    'session-a',
  )
  assert.equal(binding, null)
})

test('early binding ignores events that are not user messages', () => {
  const pendingRuns = { [TOKEN]: { flowId: 'flow-1', step: 'review', round: 1 } }
  const binding = bindFromSessionEvent(
    { type: 'assistant/message', data: { content: [{ type: 'text', text: PROMPT }] } },
    pendingRuns,
    'session-a',
  )
  assert.equal(binding, null)
  assert.equal(pendingRuns[TOKEN].sessionId, undefined)
})

test('early binding does not overwrite an existing owner', () => {
  const pendingRuns = {
    [TOKEN]: { flowId: 'flow-1', step: 'review', round: 1, sessionId: 'session-b' },
  }
  bindFromSessionEvent(
    { type: 'user/message', data: { content: [{ type: 'text', text: PROMPT }] } },
    pendingRuns,
    'session-a',
  )
  assert.equal(pendingRuns[TOKEN].sessionId, 'session-b')
})

test('early binding ignores an unknown token', () => {
  const pendingRuns = { 'fb-1111111111111111': { flowId: 'flow-1' } }
  const binding = bindFromSessionEvent(
    { type: 'user/message', data: { content: [{ type: 'text', text: PROMPT }] } },
    pendingRuns,
    'session-a',
  )
  assert.equal(binding, null)
})
