/**
 * P6-1 spike driver — verify four falsifiable premises about DSH's own
 * `ctx.workflowEngine` on an isolated DSH instance.
 *
 * This is NOT part of the test suite and NOT product code. It is the
 * reproducible command driver behind docs/spike-workflow-engine.md: it boots
 * nothing, edits nothing in the plugin, and only issues HTTP requests against
 * an already-running isolated host that carries the throwaway probe plugin.
 *
 * Usage (on the isolated host, with the spike host already up):
 *
 * ```sh
 * node scripts/spike-workflow.mjs \
 *   --port 10091 \
 *   --ingest-token "$FLOWBOARD_INGEST_TOKEN" \
 *   --workspace /tmp/dsh-fb-p6/workspace
 * ```
 *
 * Endpoints of the throwaway probe plugin (not shipped with the product):
 *   GET  /p6-spike/health|version|diag|agents|report
 *   POST /p6-spike/start|result|cancel|dispose
 *
 * The probe plugin itself is created under the isolated /tmp test home by the
 * spike operator; see the doc for its full source and the setup commands.
 * No token, credential, host name, or private address is stored in this file.
 */

import http from 'node:http'

/** Read one `--name value` argument. */
function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`)
  return i === -1 ? fallback : process.argv[i + 1]
}

const HOST = '127.0.0.1'
const PORT = Number(arg('port', '10091'))
const TOKEN = arg('ingest-token', '')
const WORKSPACE = arg('workspace', '/tmp/dsh-fb-p6/workspace')
const COOKIE = arg('cookie', '')

/** One typert RPC call over the /api bridge, resolved with its value. */
function rpc(method, args) {
  return request('POST', `/api/${method}`, {
    type: 'client-request', rpcId: `p6-${Date.now()}`, method,
    payload: { args },
  })
}

/** One JSON HTTP request, resolved with the parsed body. */
function request(method, path, body) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body), 'utf8')
    const req = http.request({
      host: HOST,
      port: PORT,
      path,
      method,
      headers: {
        ...(payload === null ? {} : { 'content-type': 'application/json', 'content-length': payload.length }),
        ...(path === '/flowboard/ingest' && TOKEN !== '' ? { 'x-flowboard-token': TOKEN } : {}),
        ...(COOKIE !== '' ? { cookie: COOKIE } : {}),
      },
    }, (res) => {
      const chunks = []
      res.on('data', c => chunks.push(c))
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        try { resolve({ status: res.statusCode, body: JSON.parse(text), raw: text }) }
        catch { resolve({ status: res.statusCode, body: null, raw: text }) }
      })
    })
    req.on('error', reject)
    if (payload !== null) req.write(payload)
    req.end()
  })
}

/** Print one labelled observation line. */
function show(label, value) {
  process.stdout.write(`${label}: ${typeof value === 'string' ? value : JSON.stringify(value)}\n`)
}

/** Sleep a bounded time. */
function sleep(ms) {
  return new Promise(r => setTimeout(r, ms))
}

/** Trigger one real flowboard event to obtain a webhookRuntime-created native Session. */
async function nativeSession(subject) {
  const event = {
    kind: 'review-requested',
    source: 'local-script',
    deliveryId: `p6-spike-${subject}`,
    subject: { kind: 'ticket', id: subject },
    title: `P6 spike ${subject}`,
    prompt: 'Do nothing.',
    workspacePath: WORKSPACE,
    workflow: 'review-loop',
  }
  const answer = await request('POST', '/flowboard/ingest', event)
  show('ingest.status', answer.status)
  show('ingest.outcome', answer.body?.data?.outcome)
  // The session is created asynchronously by webhookRuntime.dispatch.
  for (let i = 0; i < 20; i += 1) {
    const list = await request('GET', '/p6-spike/agents')
    if (list.body?.count > 0) {
      show('agents.count', list.body.count)
      return list.body.list.at(-1).id
    }
    await new Promise(r => setTimeout(r, 500))
  }
  throw new Error('no native session appeared')
}

/** Start one workflow run against an explicit live parent. */
async function start(sessionId, meta, script, maxTotalAgents) {
  const answer = await request('POST', '/p6-spike/start', {
    sessionId, meta, script, ...(maxTotalAgents === undefined ? {} : { maxTotalAgents }),
  })
  show('start', answer.body)
  if (!answer.body?.ok) throw new Error(`start failed: ${answer.raw}`)
  return answer.body.runId
}

const SPIN = 'let n = 0; while (true) { n += 1; if (n % 100000 === 0) { await agent("wait"); } }'

async function main() {
  show('version', (await request('GET', '/p6-spike/version')).body)
  show('health', (await request('GET', '/p6-spike/health')).body)
  const diag = (await request('GET', '/p6-spike/diag')).body
  show('diag.engineFound', diag.engineFound)
  show('diag.got.workflowEngine', diag.got.workflowEngine)
  show('diag.got.agents', diag.got.agents)
  show('diag.initiator', diag.initiator)

  // Pick the newest native session, and put it in the deployment's top preset
  // so the PTC guest can start on a host without a usable OS sandbox backend.
  // (A production deployment with a working bwrap/Landlock backend does not
  // need this step; the spike host has none.)
  const sessionId = await nativeSession(`mjs-${Date.now()}`)
  show('nativeSessionId', sessionId)
  if (COOKIE !== '') {
    const preset = (await rpc('permissionPresets/catalog', {})).body?.result?.value?.options?.at(-1)?.name
    if (preset !== undefined) {
      // The projection cache settles asynchronously after the knob events;
      // poll the session list and re-issue the switch until it sticks.
      for (let i = 0; i < 20; i += 1) {
        show('permissionPresets.set', (await rpc('permissionPresets/set', {
          request: { sessionId, preset },
        })).body?.result)
        await sleep(500)
        const list = (await rpc('session/list', { _request: {} })).body?.result?.value?.items ?? []
        const current = list.find(it => it.sessionId === sessionId)
        if (current?.projections?.values?.permissions?.currentValue === preset) break
      }
    }
  }

  // ① minimal script: proves start({parent}) works from an agentless plugin ctx.
  const minId = await start(sessionId, { name: 'p6-min', description: 'minimal' }, 'log("hello"); return { ok: true };')
  show('min.result', (await request('POST', '/p6-spike/result', { runId: minId })).body?.result)
  await request('POST', '/p6-spike/dispose', { runId: minId })

  // ②/④ one child: probe's workflow/agent-start hook calls flowboard_report.
  const childId = await start(sessionId, { name: 'p6-child', description: 'one child' }, 'const r = await agent("Do nothing."); return { r };')
  await new Promise(r => setTimeout(r, 4000))
  show('report', (await request('GET', '/p6-spike/report')).body)
  show('child.result', (await request('POST', '/p6-spike/result', { runId: childId })).body?.result)
  await request('POST', '/p6-spike/dispose', { runId: childId })

  // ③ cancel an actively spinning run five times, record settle latency.
  for (let i = 0; i < 5; i += 1) {
    const id = await start(sessionId, { name: `p6-spin-${i}`, description: 'cancel latency' }, SPIN, 20)
    await new Promise(r => setTimeout(r, 2000))
    const t0 = Date.now()
    const answer = await request('POST', '/p6-spike/cancel', { runId: id, reason: 'spike cancel' })
    show(`cancel.${i}.wallMs`, Date.now() - t0)
    show(`cancel.${i}.settleMs`, answer.body?.cancelToSettleMs)
    show(`cancel.${i}.result`, answer.body?.result)
    await request('POST', '/p6-spike/dispose', { runId: id })
  }
}

main().catch((error) => {
  process.stderr.write(`spike failed: ${String(error)}\n`)
  process.exitCode = 1
})
