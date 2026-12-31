// Optional offline UI examples. Requires local React 18 UMD assets and Chromium.
import { execFile } from 'node:child_process'
import { readFileSync, mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'

const [browser, modules, output] = process.argv.slice(2)
if (!browser || !modules || !output) throw Error('Usage: node scripts/render-demo.mjs <chromium> <react-modules> <output>')
const root = resolve(import.meta.dirname, '..')
const read = file => readFileSync(join(root, file), 'utf8')
const pages = ['sources', 'workflows', 'flows', 'events']
const flows = ['verify-loop', 'delivery-pipeline', 'review-loop'].map(name => {
  const definition = JSON.parse(read('flows/' + name + '.json'))
  const steps = Object.entries(definition.steps).map(([id, step]) => ({
    name: id, ...step, on_failKeys: Object.keys(step.on_fail),
  }))
  return { name, entry: definition.entry, steps, enabled: true, origin: 'system' }
})
function init(workflows) {
  const index = Number(location.pathname.slice(1))
  const subject = { kind: 'document', id: 'demo' }
  const now = Date.UTC(2024, 0, 2, 9)
  const sources = [
    { id: 'sample-docs', kind: 'fs-watch', label: '样例文档', enabled: true, eventCount: 1, lastEventAt: now },
    { id: 'sample-poll', kind: 'http-poll', label: '状态变化', enabled: true, eventCount: 0, lastEventAt: null },
  ]
  const active = { id: 'demo-01', subject, workflow: 'verify-loop', status: 'running', currentStep: 'check',
    round: 1, sessionId: 'demo-session', updatedAt: now }
  const events = ['event.received', 'flow.started', 'flow.step_started', 'flow.step_reported', 'flow.done']
    .map((event, i) => ({ event, source: 'sample-docs', flowId: active.id, subject, ts: now + i * 1000,
      step: [2, 3].includes(i) ? 'check' : '', verdict: i === 3 ? 'passed' : '' }))
  const data = { workflows, sources, flows: [active], events }
  const report = window.fetch.bind(window)
  window.fetch = async url => {
    const key = new URL(url, location.href).pathname.split('/').pop()
    return { status: 200, json: async () => ({ ok: true, data: data[key] ?? [] }) }
  }
  let Panel
  window.__ModuleLoader__ = { load(module) {
    module.factory(() => window.React).apply({
      locale: { register() {}, bind: () => key => key }, effect: f => f(),
      slots: { inject: (_, f) => f(), register: (s, view) => { if (s.name === 'main') Panel = view } },
    })
  } }
  addEventListener('DOMContentLoaded', () => {
    ReactDOM.createRoot(document.querySelector('main')).render(React.createElement(Panel, {}))
    const wait = setInterval(() => {
      const tab = document.querySelector('[data-tab="' + ['sources','workflows','flows','events'][index] + '"]')
      if (!tab) return
      if (tab.getAttribute('aria-selected') !== 'true') return tab.click()
      if (index === 1) {
        const show = [...document.querySelectorAll('button')].find(b => b.textContent === '展开步骤')
        if (!document.body.innerText.includes('收起步骤') && show) return show.click()
      }
      if (!document.body.innerText.includes(['样例文档', '收起步骤', 'demo-session', 'demo-01'][index])) return
      clearInterval(wait)
      void report('/ready/' + index)
    }, 40)
  })
}

const html = `<!doctype html><meta charset="utf-8"><style>
:root{--dsw-alias-bg-layer-1:#fff;--dsw-alias-bg-layer-2:#f9fafc;--dsw-alias-border-l1:#d5dae3;
--dsw-alias-border-l2:#ccd5e2;--dsw-alias-label-primary:#182537;--dsw-alias-label-secondary:#495d75;
--dsw-alias-brand-primary:#1454bd;--dsw-alias-interactive-bg-active:#e7effe;--dsw-alias-state-success-primary:#00775b;
--dsw-alias-label-primary-foreground:white;--dsw-alias-button-primary-fill:#1454bd;--dsw-alias-state-error-primary:#b2253b;
--dsw-alias-state-warn-primary:#914e00}*{box-sizing:border-box}body{font:15px/1.45 system-ui;margin:0;color:#182537;background:#fff}
header{font-size:14px;color:#334e70;padding:14px 22px;background:#f0f5fb;border-bottom:1px solid #dce4f2}
main{height:calc(100vh - 50px);display:flex;flex-direction:column;padding:4px 10px}</style>
<header>Flowboard　/　界面演示 · 使用样例数据</header><main></main>
<script src="/react.js"></script><script src="/dom.js"></script>
<script>(${init.toString()})(${JSON.stringify(flows).replaceAll('<','\\u003c')})</script>
<script src="/client.js"></script>`
const assets = new Map([
  ['/react.js', readFileSync(join(modules, 'react/umd/react.production.min.js'))],
  ['/dom.js', readFileSync(join(modules, 'react-dom/umd/react-dom.production.min.js'))],
  ['/client.js', read('client.js')],
])
const ready = new Set()
const server = createServer((req, res) => {
  if (assets.has(req.url)) return res.writeHead(200, { 'Content-Type': 'text/javascript' }).end(assets.get(req.url))
  if (/^\/ready\/[0-3]$/.test(req.url)) {
    ready.add(Number(req.url.at(-1)))
    return res.writeHead(204).end()
  }
  if (!/^\/[0-3]$/.test(req.url)) return res.writeHead(404).end()
  res.writeHead(200, { 'Content-Type': 'text/html;charset=utf-8', 'Content-Security-Policy': "default-src 'self';style-src 'unsafe-inline';script-src 'self' 'unsafe-inline'" }).end(html)
})
mkdirSync(output, { recursive: true })
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
const profile = mkdtempSync(join(tmpdir(), 'flowboard-example-'))
try {
  for (const [i, name] of pages.entries()) {
    await promisify(execFile)(browser, [
      '--headless', '--disable-background-networking', '--no-first-run', '--disable-extensions',
      '--user-data-dir=' + profile, '--window-size=1024,760', '--force-device-scale-factor=1',
      '--virtual-time-budget=1800', '--screenshot=' + resolve(output, name + '.png'),
      'http://127.0.0.1:' + server.address().port + '/' + i,
    ], { timeout: 15000 })
    if (!ready.has(i)) throw Error('Incomplete rendering: ' + name)
    console.log(name, 'ready')
  }
} finally {
  server.close()
  rmSync(profile, { recursive: true, force: true, maxRetries: 3 })
}
