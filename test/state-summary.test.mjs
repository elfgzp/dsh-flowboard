import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { apply } from '../index.js'
import { flowboardPaths } from '../src/lib/paths.js'
import { openObservedStore } from '../src/lib/state-summary.js'
import { openStore, readState } from '../src/lib/store.js'

const id = 'fb-0000000000000001'
const token = 'fb-0000000000000002'
const sample = { id, status:'running', round:1, updatedAt:123, errorCause:null }

function temp(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'flowboard-test-'))
  t.after(() => fs.rmSync(home, { recursive:true, force:true }))
  return home
}

function fixture(t) {
  return openObservedStore(path.join(temp(t), 'ledger.json'))
}

test('initial state and revisions contain only immutable, validated public fields', async t => {
  const file = path.join(temp(t), 'ledger.json')
  const seed = openStore(file)
  const privateText = 'https://example.test/hidden'
  await seed.update(state => {
    state.flows[id] = {
      ...sample, prompt:privateText, workspacePath:privateText, subject:{id:privateText},
      sessionId:privateText, currentStep:privateText, steps:{}, lastSummary:privateText
    }
    state.flows[privateText] = {...sample,id:privateText}
    state.flows['fb-0000000000000003'] = {...sample, id:'fb-0000000000000003', status:privateText}
    state.flows['fb-0000000000000004'] = sample
    state.pendingRuns[token] = {flowId:id, sessionId:privateText}
  })
  const {store,getStateSummary,subscribeState} = openObservedStore(file)
  const before = getStateSummary()
  assert.deepEqual(before, {revision:0, flows:[sample]})
  assert.throws(() => { before.flows[0].status = 'done' }, TypeError)
  assert.throws(() => before.flows.pop(), TypeError)
  assert.throws(() => { before.revision = 99 }, TypeError)
  const seen = []
  subscribeState(change => seen.push(change))
  await store.update(state => { state.flows[id].prompt = 'new private note' })
  assert.deepEqual(seen, [])
  await store.update(state => {
    Object.assign(state.flows[id],{round:-1,updatedAt:privateText,errorCause:privateText})
  })
  assert.deepEqual(getStateSummary(), {revision:1, flows:[{...sample,round:null,updatedAt:null,errorCause:null}]})
  assert.deepEqual(seen,[{revision:1}])
  assert.ok(Object.isFrozen(seen[0]))
  assert.deepEqual(before.flows,[sample])
})

test('failed atomic replacement and in-memory changes never reach observers', async t => {
  const {store,getStateSummary,subscribeState} = fixture(t)
  const seen = []
  subscribeState(change => seen.push([change, readState(store.stateFile).flows[id].status]))
  const backup = store.stateFile+'.saved'
  fs.renameSync(store.stateFile,backup)
  fs.mkdirSync(store.stateFile)
  await assert.rejects(store.update(state => {state.flows[id] = {...sample}}))
  assert.deepEqual(getStateSummary(), {revision:0,flows:[]})
  assert.deepEqual(seen,[])
  fs.rmdirSync(store.stateFile)
  fs.renameSync(backup,store.stateFile)
  await store.update(state => {state.flows[id].status = 'done'})
  store.state.flows[id].status = 'abandoned'
  assert.deepEqual(seen,[[{revision:1},'done']])
  assert.equal(getStateSummary().flows[0].status,'done')
})

test('listeners cannot reject the write, stall the next one, or outlive disposal', {timeout:3000}, async t => {
  const {store,getStateSummary,subscribeState,dispose} = fixture(t)
  assert.throws(() => subscribeState(null),TypeError)
  const seen = []
  subscribeState(() => { throw Error('sync failure') })
  subscribeState(async () => { throw Error('async failure') })
  subscribeState(() => new Promise(() => {}))
  const listener = change => seen.push(change.revision)
  const off = subscribeState(listener)
  subscribeState(listener)
  assert.deepEqual(seen,[])
  await store.update(state => {state.flows[id] = {...sample}})
  off()
  off()
  await store.update(state => {state.sourceState = {}})
  await store.update(state => {delete state.flows[id]})
  assert.deepEqual(getStateSummary(),{revision:2,flows:[]})
  assert.deepEqual(seen,[1,1,2])
  dispose()
  await store.update(state => {state.flows[id] = {...sample}})
  assert.deepEqual(seen,[1,1,2])
})

test('internal projection errors cannot turn a committed update into a failed one', async t => {
  const store = openStore(path.join(temp(t),'ledger.json'), {
    prepareCommit() { return () => { throw Error('observer failure') } },
  })
  await store.update(state => { state.flows[id] = {...sample} })
  assert.equal(readState(store.stateFile).flows[id].id,id)
})

test('the real service observes a missing receipt without dispatching a session', async t => {
  const home = temp(t)
  const cleanups = []
  let dispatches = 0
  let service
  let event
  const ctx = {
    get(name) { return name === 'dshHomePath' ? () => home : undefined },
    webhookRuntime: {register:() => () => {},dispatch:() => {dispatches++}},
    webServer: {register:() => () => {}},
    tools: {register:() => () => {}},
    effect(run) { const dispose = run(); cleanups.push(dispose); return dispose },
    on(name,fn) { if (name === 'session/event') event = fn },
    reflect: {provide(name,value) { if (name === 'flowboardSources') service = value; return () => {} }},
  }
  const paths = flowboardPaths(ctx)
  await openStore(paths).update(state => {
    state.flows[id] = {...sample, subject:{id:'demo',kind:'sample'}}
    state.pendingRuns[token] = {flowId:id, sessionId:'demo', step:'check', round:1}
  })
  try {
    apply(ctx,{})
    const seen = []
    service.subscribeState(change => seen.push(change))
    assert.deepEqual(service.getStateSummary(),{revision:0,flows:[sample]})
    event({id:'demo'},{type:'turn/end',data:{reason:{kind:'completed'}}})
    for (let i=0;i<200 && !Object.keys(readState(paths.stateFile).deliveries).length;i++) await delay(10)
    assert.equal(Object.keys(readState(paths.stateFile).deliveries).length,1)
    assert.deepEqual(seen,[{revision:1}])
    const flow = service.getStateSummary().flows[0]
    assert.equal(flow.status,'waiting_human')
    assert.equal(flow.errorCause,'report_missing')
    assert.equal(dispatches,0)
  } finally {
    for (const dispose of cleanups.reverse()) await dispose?.()
  }
})
