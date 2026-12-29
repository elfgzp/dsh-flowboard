import test from 'node:test'
import assert from 'node:assert/strict'
import {tmpdir} from 'node:os'
import {createDispatchWorkflow, resolveTarget, reviewProgress, createSourceKindRegistry} from '../src/lib/sdk.js'

const options = {kind:'lab',workflow:'quality-check',prompt:'Check evidence.json',title:'Check ',
  label:{en:'Lab',zh:'实验室'}}
const input = {sourceId:'east',requestId:'batch-9',workspacePath:tmpdir()}
const def = {id:input.sourceId,kind:options.kind,enabled:true,intervalMs:5000}
test('unique target by registered label, never a substring or an ambiguous match', () => {
  const labels = {a:'Build-1', b:'Build-2',c:'Lint'}
  assert.equal(resolveTarget('运行 BUILD-1 和 build-1。',labels),'a')
  for(const name of ['pre-Build-1','build-12','lint2','lint build-2','other',''])
    assert.equal(resolveTarget(name,labels),null)
  assert.equal(resolveTarget('lint',{...labels,d:'LINT'}),null)
})
test('probe, poll, and persistent delivery identity are separate',async()=>{
  const {source,event,find} = createDispatchWorkflow(options)
  let calls=0
  const spec=source({probe:()=>({total:7}),dispatch:({sourceId})=>{
    calls++
    const item=event({...input,sourceId})
    return {events:[item,item],values:{last:item.deliveryId}}
  }})
  const registry=createSourceKindRegistry()
  const close=registry.register(spec)
  assert.equal((await spec.probe()).total,7)
  assert.equal(calls,0)
  assert.throws(()=>spec.createPoller({...def,enabled:false}))
  assert.throws(()=>spec.createPoller({...def,workflow:'changed'}))
  const result=await spec.createPoller({...def,error:null}).pollOnce()
  assert.equal(result.ok,true)
  assert.equal(result.events.length,1)
  const [item]=result.events
  assert.equal(item.permissionPreset,'read-only')
  assert.equal(item.dedupeKey,result.values.last)
  assert.equal(find({flows:{x:{...item,status:'done'}}},input.requestId).status,'done')
  assert.throws(()=>find({flows:{x:item,y:item}},input.requestId))
  close()
})
test('untrusted event changes, concurrent calls and poll errors preserve the cursor',async()=>{
  const {source,event}=createDispatchWorkflow(options)
  const previousValues={cursor:{n:7}}
  const spec=source({probe:()=>({}),dispatch:async state=>{
    state.previousValues.cursor.n++
    return {events:[{...event(input),prompt:'changed'}],values:state.previousValues}
  }})
  const poller=spec.createPoller(def)
  const results=await Promise.all([poller.pollOnce({previousValues}),poller.pollOnce({previousValues})])
  assert.deepEqual(results.map(r=>r.errorType),['dispatch_failed','busy'])
  for (const r of results) {
    assert.deepEqual(r.events,[])
    assert.equal(r.values.cursor.n,7)
  }
  assert.throws(()=>event({...input,requestId:'../other'}))
  assert.throws(()=>event({...input,model:{provider:'x',model:'y',apiKey:'extra'}}))
  assert.throws(()=>event({...input,workspacePath:'relative'}))
})
test('bind the current step and round, never infer success from a session alone',()=>{
  const flow={id:'f',round:3}
  const run={step:'check',round:3,flowId:'f',sessionId:'new'}
  const data={pendingRuns:{a:run},receipts:{one:{...run,round:2,applied:true},two:{...run,applied:false}}}
  assert.equal(reviewProgress(data,flow,'check').sessionId,'new')
  assert.equal(reviewProgress(data,flow,'check').receipt,undefined)
  data.receipts.three={...run,sessionId:'reported',applied:true,verdict:'passed'}
  assert.equal(reviewProgress(data,flow,'check').sessionId,'reported')
  assert.equal(reviewProgress(data,flow,'other').receipt,undefined)
})
test('explicit labels support Han characters without matching partial names',()=>{
  const labels={a:'测试机-2',b:'工位A',c:'build-3'}
  assert.equal(resolveTarget('请核对[测试机-2]的状态',labels),'a')
  assert.equal(resolveTarget('【工位a】 复查 [工位A]',labels),'b')
  for(const title of ['【测试机-20】','【测试机-2】 [工位A]','[测试机-2] build-3','在测试机-2上运行','【旧测试机-2】','[测试机-2】'])
    assert.equal(resolveTarget(title,labels),null)
  assert.equal(resolveTarget('[测试机-2]',{...labels,dup:'测试机-2'}),null)
  assert.equal(resolveTarget('[工位A]',{...labels,d:'A'}),'b')
  assert.equal(resolveTarget('【工位A】 A',{...labels,d:'a'}),null)
})
