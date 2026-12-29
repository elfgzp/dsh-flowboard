/**
 * Real-instance smoke check for the route layer (P1-7).
 *
 * This script is NOT part of the test suite: it boots the **real** DSH host
 * web server (the package shipped inside the installed Harness) with the real
 * store, the real audit trail, the real flow loader, the real source
 * registry and the real executor, and drives real HTTP requests against it.
 *
 * It exists to prove the thing the unit tests cannot: that the route
 * descriptors this layer produces are accepted by the host, that the prefix
 * matcher behaves as the panel expects, and that the two fences answer with
 * the right status codes over a real socket.
 *
 * Run with:
 *
 * ```sh
 * DSH_FB_SMOKE_HOME=/tmp/dsh-fb-p1 \
 *   node scripts/smoke-routes.mjs
 * ```
 *
 * The Harness home is isolated under `/tmp/dsh-fb-p1`; nothing outside it is
 * written. The listener binds `127.0.0.1:52121`.
 */

import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { Readable } from 'node:stream'

const HARNESS = '/tmp/dshapp/dsh/node_modules'
const HOST_WEBSERVER = path.join(HARNESS, '@deepseek-ai/dsh-host-webserver/lib/index.js')

const HOME = process.env.DSH_FB_SMOKE_HOME ?? '/tmp/dsh-fb-p1'
const HOST = '127.0.0.1'
const PORT = Number(process.env.DSH_FB_SMOKE_PORT ?? 52121)
const INGEST_TOKEN = 'smoke-ingest-token'

/**
 * Import the real host web server plugin.
 *
 * @returns {Promise<object>} the plugin module
 */
async function loadHostWebserver() {
  return import(pathToFileURL(HOST_WEBSERVER).href)
}

/**
 * Import a module from the flowboard package.
 *
 * @param {string} relative - the path below the package root
 * @returns {Promise<object>} the module
 */
async function loadFlowboard(relative) {
  const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..')
  return import(pathToFileURL(path.join(root, relative)).href)
}

/**
 * Perform one HTTP request.
 *
 * @param {object} options - the request options
 * @param {string} options.path - the request path
 * @param {string} [options.method='GET'] - the method
 * @param {object} [options.body] - the JSON body
 * @param {Record<string, string>} [options.headers] - the headers
 * @returns {Promise<{ status: number, body: string }>} the answer
 */
function request(options) {
  return new Promise((resolve, reject) => {
    const payload = options.body === undefined ? null : Buffer.from(JSON.stringify(options.body), 'utf8')
    const req = http.request(
      {
        host: HOST,
        port: PORT,
        path: options.path,
        method: options.method ?? 'GET',
        headers: {
          host: `${HOST}:${PORT}`,
          ...(payload === null ? {} : { 'content-type': 'application/json', 'content-length': payload.length }),
          ...(options.headers ?? {}),
        },
      },
      (res) => {
        const chunks = []
        res.on('data', (chunk) => chunks.push(chunk))
        res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }))
      },
    )
    req.on('error', reject)
    if (payload !== null) req.write(payload)
    req.end()
  })
}

/**
 * Assert one condition and record the outcome.
 *
 * @param {string} name - what was checked
 * @param {boolean} condition - whether it held
 * @param {string} [detail] - extra detail for a failure
 * @returns {void}
 */
const failures = []
function check(name, condition, detail = '') {
  if (condition) {
    process.stdout.write(`  ok   ${name}\n`)
    return
  }
  failures.push(`${name}${detail === '' ? '' : ` — ${detail}`}`)
  process.stdout.write(`  FAIL ${name}${detail === '' ? '' : ` — ${detail}`}\n`)
}

async function main() {
  fs.rmSync(HOME, { recursive: true, force: true })
  fs.mkdirSync(HOME, { recursive: true })

  const { createRoutes, API_PREFIX, INGEST_PATH } = await loadFlowboard('src/lib/routes.js')
  const { openStore } = await loadFlowboard('src/lib/store.js')
  const { openAudit } = await loadFlowboard('src/lib/audit.js')
  const { loadFlows } = await loadFlowboard('src/lib/flows.js')
  const { createExecutor } = await loadFlowboard('src/lib/executor.js')
  const { createDefaultSourceRegistry } = await loadFlowboard('src/lib/sources.js')
  const { flowboardPaths } = await loadFlowboard('src/lib/paths.js')

  const paths = flowboardPaths({ get: () => undefined })
  const stateFile = path.join(HOME, 'data', 'flowboard', 'state.json')
  const auditFile = path.join(HOME, 'state', 'flowboard', 'audit.jsonl')
  fs.mkdirSync(path.dirname(stateFile), { recursive: true })
  fs.mkdirSync(path.dirname(auditFile), { recursive: true })

  const store = openStore(stateFile)
  const audit = openAudit(auditFile)
  const { flows, errors } = loadFlows({ systemDir: paths.systemFlowsDir })
  const sources = createDefaultSourceRegistry({ loopbackToken: INGEST_TOKEN })

  const dispatched = []
  const executor = createExecutor({
    store,
    audit,
    flows,
    sources,
    webhookRuntime: {
      dispatch(delivery) {
        dispatched.push(delivery)
        return { ok: true }
      },
    },
  })

  // Mount the routes on the real host web server, booted through Cordis the
  // way the Harness boots it.
  const hostWebserver = await loadHostWebserver()
  const connectionPlugin = await import(
    pathToFileURL(path.join(HARNESS, '@deepseek-ai/dsh-client-connection/lib/index.js')).href
  )
  const cordis = await import(pathToFileURL(path.join(HARNESS, '@deepseek-ai/cordis/lib/index.js')).href)

  const app = new cordis.Context()
  await app.plugin(hostWebserver.WebServer, { host: HOST, port: PORT })
  await app.plugin(connectionPlugin, { trustedHosts: [] })

  const webServer = app.get('webServer')
  if (webServer === undefined) throw new Error('the host web server did not start')

  // The real connection service: its own `webserver/authorize` listener
  // admits or refuses every request before the route handler runs. A cookie
  // verifier stands in for the Harness's own token provider.
  const connection = app.get('connection')
  if (connection === undefined) throw new Error('the connection service did not start')
  const authentication = app.get('connection.authentication')
  const peer = connection.createPeer({ principal: { kind: 'owner' } })
  authentication.register({
    authenticate(request) {
      const cookie = String(request?.headers?.cookie ?? '')
      return cookie.includes('flowboard_session=') ? peer : undefined
    },
  })

  const { routes, dispose } = createRoutes({
    connection,
    store,
    audit,
    flows,
    sources,
    executor,
    ingestToken: INGEST_TOKEN,
    logger: { warn() {} },
  })

  for (const route of routes) webServer.register(route)

  process.stdout.write(`\nflowboard route smoke check — http://${HOST}:${PORT}\n\n`)

  // ① The panel endpoints refuse an unauthenticated request.
  const unauth = await request({ path: `${API_PREFIX}/sources` })
  check('panel refuses an unauthenticated request', unauth.status === 401, `status ${unauth.status}`)

  // ② The panel endpoints answer an authenticated request.
  const cookie = { cookie: 'flowboard_session=abc' }
  const sourcesAnswer = await request({ path: `${API_PREFIX}/sources`, headers: cookie })
  check('panel answers the sources list', sourcesAnswer.status === 200, `status ${sourcesAnswer.status}`)
  const sourcesBody = JSON.parse(sourcesAnswer.body)
  check('the sources list carries both generic sources', sourcesBody.ok === true && sourcesBody.data.length === 2)

  const workflows = await request({ path: `${API_PREFIX}/workflows`, headers: cookie })
  const workflowsBody = JSON.parse(workflows.body)
  check(
    'the workflows list carries the shipped review-loop',
    workflows.status === 200 && workflowsBody.data.some((entry) => entry.name === 'review-loop'),
  )
  check('the workflows list carries no load error', workflowsBody.data.every((entry) => entry.error === undefined))

  const flowsAnswer = await request({ path: `${API_PREFIX}/flows`, headers: cookie })
  check('the flows list answers', flowsAnswer.status === 200 && JSON.parse(flowsAnswer.body).ok === true)

  const events = await request({ path: `${API_PREFIX}/events?limit=5`, headers: cookie })
  check('the events list answers', events.status === 200 && JSON.parse(events.body).ok === true)

  // ③ The retry endpoint refuses an unknown flow with 404.
  const retry = await request({ path: `${API_PREFIX}/flows/flow-1/retry`, method: 'POST', headers: cookie })
  check('the retry endpoint answers 404 for an unknown flow', retry.status === 404, `status ${retry.status}`)
  check('the retry endpoint names the reason', /unknown_flow/.test(retry.body))

  // ④ The trigger goes through the manual source into the executor.
  const trigger = await request({
    path: `${API_PREFIX}/trigger`,
    method: 'POST',
    headers: cookie,
    body: {
      subjectKind: 'ticket',
      subjectId: 'SMOKE-1',
      title: 'smoke trigger',
      prompt: 'look at this',
      workflow: 'review-loop',
      workspacePath: os.tmpdir(),
    },
  })
  check('the trigger answers', trigger.status === 200, `status ${trigger.status}`)
  check('the trigger dispatched one native session', dispatched.length === 1, `dispatched ${dispatched.length}`)
  // The run token of the dispatched step binds the native session; the panel
  // has no use for it, so the answer must not carry it.
  const runToken = dispatched[0].deliveryId
  check('the trigger answer carries no run token', !trigger.body.includes(runToken))
  check('the trigger answer carries no run token field', JSON.parse(trigger.body).data.outcome.runToken === undefined)

  // ⑤ The ingress fences.
  const ingest = await request({
    path: INGEST_PATH,
    method: 'POST',
    headers: { 'x-flowboard-token': INGEST_TOKEN },
    body: {
      deliveryId: 'smoke-1',
      subject: { kind: 'ticket', id: 'SMOKE-2' },
      title: 'smoke ingest',
      prompt: 'look at this too',
      workspacePath: os.tmpdir(),
      workflow: 'review-loop',
    },
  })
  check('the ingress accepts a fenced request with 202', ingest.status === 202, `status ${ingest.status}`)
  check('the ingress dispatched a native session', dispatched.length === 2, `dispatched ${dispatched.length}`)

  // The non-loopback refusal. A real HTTP call always arrives over a
  // loopback socket, so the remote fence is exercised by handing the
  // registered route a request whose socket claims another machine.
  const ingressRoute = routes.find((route) => route.path === INGEST_PATH)
  const nonLoopback = await new Promise((resolve) => {
    const chunks = []
    const response = {
      status: 0,
      body: '',
      headersSent: false,
      destroyed: false,
      setHeader() {},
      writeHead(status) {
        this.status = status
        this.headersSent = true
      },
      end(body) {
        if (body !== undefined) this.body = body
      },
    }
    const request = Object.assign(Readable.from([Buffer.from('{}', 'utf8')]), {
      method: 'POST',
      url: INGEST_PATH,
      headers: { host: `${HOST}:${PORT}`, 'x-flowboard-token': INGEST_TOKEN },
      socket: { remoteAddress: '192.0.2.1', destroyed: false },
    })
    void ingressRoute.handler(request, response).then(() => {
      resolve({ status: response.status, body: response.body })
    })
  })
  check('the ingress refuses a non-loopback caller with 403', nonLoopback.status === 403, `status ${nonLoopback.status}`)
  check('the non-loopback refusal names the reason', JSON.parse(nonLoopback.body).error.code === 'forbidden')

  const wrongToken = await request({
    path: INGEST_PATH,
    method: 'POST',
    headers: { 'x-flowboard-token': 'wrong' },
    body: { deliveryId: 'smoke-2', subject: { kind: 't', id: 'T' }, title: 'x', prompt: 'y', workspacePath: '/tmp' },
  })
  check('the ingress refuses a wrong token with 401', wrongToken.status === 401, `status ${wrongToken.status}`)

  const badBody = await request({
    path: INGEST_PATH,
    method: 'POST',
    headers: { 'x-flowboard-token': INGEST_TOKEN },
    body: { deliveryId: 'smoke-3' },
  })
  check('the ingress refuses an illegal body with 400', badBody.status === 400, `status ${badBody.status}`)

  // ⑥ No answer ever carries the token.
  const allAnswers = [unauth, sourcesAnswer, workflows, flowsAnswer, events, retry, trigger, ingest, wrongToken, badBody]
  check(
    'no answer carries the ingest token',
    allAnswers.every((answer) => !answer.body.includes(INGEST_TOKEN)),
  )

  // ⑦ The audit trail and the ledger hold no token either.
  const auditText = fs.readFileSync(auditFile, 'utf8')
  check('the audit trail holds no token', !auditText.includes(INGEST_TOKEN))
  const stateText = fs.readFileSync(stateFile, 'utf8')
  check('the ledger holds no token', !stateText.includes(INGEST_TOKEN))

  // ⑧ The ledger holds the flows the trigger and the ingress opened.
  const ledger = JSON.parse(stateText)
  const ledgerFlows = Object.keys(ledger.flows ?? {})
  check('the trigger and the ingress opened two flows', ledgerFlows.length === 2, `${ledgerFlows.length} flows`)
  check(
    'the ledger holds the flow of the trigger',
    Object.values(ledger.flows ?? {}).some((flow) => flow.subject?.id === 'SMOKE-1'),
  )
  check(
    'the ledger holds the flow of the ingress',
    Object.values(ledger.flows ?? {}).some((flow) => flow.subject?.id === 'SMOKE-2'),
  )

  dispose()
  webServer.server.close()

  process.stdout.write('\n')
  if (failures.length > 0) {
    process.stdout.write(`FAILED (${failures.length}):\n`)
    for (const failure of failures) process.stdout.write(`  - ${failure}\n`)
    process.exitCode = 1
    return
  }
  process.stdout.write('all checks passed\n')
}

await main()
