import test from 'node:test'
import assert from 'node:assert/strict'
import {createServer} from 'node:http'
import {randomUUID} from 'node:crypto'
import {spawn} from 'node:child_process'
import {mkdtemp, writeFile, rm, access} from 'node:fs/promises'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {once} from 'node:events'
import {setTimeout as delay} from 'node:timers/promises'
import * as sdk from '../dist/index.js'

async function gateway(t) {
  const token=randomUUID(), secret=randomUUID(), calls=[]
  const mock={provider:'codex',minimum:'1.1.0',interval:60000}
  const server=createServer(async(req,res)=>{
    let raw=''
    for await(const chunk of req) raw+=chunk
    const body=raw ? JSON.parse(raw) : undefined
    calls.push({path:req.url,body,key:req.headers['idempotency-key']})
    let response={}
    if(req.headers.authorization !== 'Bearer '+token || req.headers['x-handrail-lease-contract']!=='1') {
      res.statusCode=401
    } else if(mock.failure) {
      res.statusCode=mock.failure.status
      response={code:mock.failure.code,max_slots:2,message:secret}
    } else if(req.url.startsWith('/v1/workloads/')) {
      response=mock.status
    } else if(req.url.endsWith('/providers')) {
      response={providers:sdk.providers.map(provider=>({provider,min_cli_version:mock.minimum}))}
    } else if(req.url.endsWith('/renew') && mock.failRenewOnce) {
      mock.failRenewOnce=false
      res.statusCode=503
    } else if(/\/(leases|renew)$/.test(req.url)) {
      res.statusCode=req.url.endsWith('/leases')?201:200
      const now=Date.now()
      response={workload:mock.workload,lease_id:'abc',provider:mock.provider,model:'model-A',slots_granted:1,
        expires_at:new Date(now+120000),renew_after:new Date(now+mock.interval),
        credential:{base_url:'http://relay.invalid/v1',token:secret,env:{},delivery: mock.provider==='antigravity'?'direct':'gateway',cli_config:{}}}
    } else if(req.url.endsWith('/abc')) response={state:'active'}
    res.end(JSON.stringify(response))
  })
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  t.after(()=>{server.closeAllConnections();server.close()})
  const url='http://127.0.0.1:'+server.address().port
  return Object.assign(mock,{client:sdk.createLeaseClient({url,token}),token,secret,url,calls})
}
test('lease lifecycle maps contract fields and serializes release',async t=>{
  const {client,calls}=await gateway(t)
  const lease=await client.lease({provider:['codex','claude_code'],consumerRef:'job',ttlSeconds:60})
  assert.deepEqual(calls[0],{path:'/v1/leases',key:'job/lease',body:{provider:['codex','claude_code'],consumer_ref:'job',ttl_seconds:60}})
  assert.equal((await lease.get()).state,'active')
  await lease.renew({slots:2})
  const usage={input_tokens:10,output_tokens:20}
  await Promise.all([lease.release({usage,exitCode:3}),lease.release()])
  assert.deepEqual(calls.at(-1).body,{usage,exit_code:3})
  assert.equal(calls.length,4)
  await client.capacity()
  await client.providers()
})
test('background renew retries transient failure',async t=>{
  const mock=await gateway(t)
  mock.interval=60
  mock.failRenewOnce=true
  const renewed=Promise.withResolvers()
  const lease=await mock.client.lease({provider:'active'},{onRenew:renewed.resolve})
  try {
    await Promise.race([renewed.promise,delay(6500,undefined,{ref:false}).then(()=>assert.fail('renew timed out'))])
    assert.ok(mock.calls.filter(c=>c.path.endsWith('/renew')).length>=2)
  } finally {await lease.release()}
})
test('typed gateway errors omit untrusted text',async t=>{
  const m=await gateway(t)
  for(const [code,status,Type] of [
    ['slots_unavailable',409,sdk.SlotsUnavailableError],['provider_quota_exhausted',429,sdk.ProviderQuotaExhaustedError],
    ['project_budget_exhausted',429,sdk.ProjectBudgetExhaustedError],['provider_not_allowed',403,sdk.ProviderNotAllowedError],
    [m.secret,500,sdk.LeaseError]
  ]) {
    m.failure={code,status}
    await assert.rejects(m.client.lease({provider:'active'}),e=>e instanceof Type && e.status===status && !e.stack.includes(m.secret))
  }
})
async function fixture(t,m) {
  const dir=await mkdtemp(join(tmpdir(),'fake-clis-'))
  t.after(()=>rm(dir,{recursive:true,force:true}))
  const source=`#!/usr/bin/env node
const fs=require('node:fs')
if(process.argv[2]==='--version'){console.log('3.2.3');process.exit(0)}
const env=process.env
if(env.HANDRAIL_AGENT_RUNTIME_TOKEN)process.exit(99)
const config=env.CODEX_HOME?fs.readFileSync(env.CODEX_HOME+'/config.toml','utf8'):''
console.log(JSON.stringify({home:env.HOME,config,env:Object.fromEntries(Object.entries(env).filter(([k])=>/^(OPENAI_|HANDRAIL_LEASE|ANTHROPIC_|XAI_|GEMINI_)/.test(k)))}))
if(process.argv.includes('wait')){process.on('SIGTERM',()=>process.exit(42));setInterval(()=>{},1000);console.log('ready')}
else process.exitCode=17
`
  for(const bin of ['codex','claude','grok','agy']) await writeFile(join(dir,bin),source,{mode:0o700})
  return (args,prog=process.execPath)=>{
    const proc=spawn(prog,args,{env:{...process.env,PATH:dir+':'+process.env.PATH,HANDRAIL_AGENT_RUNTIME_TOKEN:m.token,HANDRAIL_AGENT_RUNTIME_URL:m.url}})
    let output='',stderr=''
    proc.stdout.on('data',d=>output+=d)
    proc.stderr.on('data',d=>stderr+=d)
    const done=once(proc,'close').then(([code])=>({code,output,stderr}))
    return {proc,done,stdout:()=>output}
  }
}
for(const [provider,key] of Object.entries({codex:'HANDRAIL_LEASE_TOKEN',claude_code:'ANTHROPIC_AUTH_TOKEN',grok_build:'XAI_API_KEY',antigravity:'GEMINI_API_KEY'})) {
  test('default exec config and redaction for '+provider,async t=>{
    const m=await gateway(t)
    m.provider=provider
    const run=await fixture(t,m)
    const {code,output,stderr}=await run(['dist/cli.js','exec','active']).done
    assert.equal(code,17)
    assert.ok(![m.secret,m.token].some(s=>(output+stderr).includes(s)))
    const data=JSON.parse(output)
    assert.equal(data.env[key],'[redacted]')
    if(provider==='codex') {
      assert.match(data.config,/\[model_providers\.handrail\]/)
      assert.match(data.config,/env_key = "HANDRAIL_LEASE_TOKEN"/)
      assert.match(data.config,/wire_api = "responses"/)
    }
    await assert.rejects(access(data.home))
    assert.deepEqual(m.calls.at(-1).body,{exit_code:17})
  })
}
test('exec forwards SIGTERM and releases with child exit code',async t=>{
  const m=await gateway(t), run=await fixture(t,m)
  const job=run(['dist/cli.js','exec','active','--','codex','wait'])
  t.after(()=>job.proc.kill('SIGTERM'))
  for(let i=0;i<200 && !job.stdout().includes('ready');i++) await delay(20)
  assert.match(job.stdout(),/ready/)
  job.proc.kill('SIGTERM')
  assert.equal((await job.done).code,42)
  assert.equal(m.calls.at(-1).body.exit_code,42)
})
test('doctor and exec enforce gateway minimum',async t=>{
  const m=await gateway(t),run=await fixture(t,m)
  assert.equal((await run(['dist/cli.js','doctor']).done).code,0)
  m.minimum='4.0.0'
  for(const args of [['doctor'],['exec','codex']]) {
    const {code,stderr}=await run(['dist/cli.js',...args]).done
    assert.equal(code,1)
    assert.match(stderr,/codex requires 4.0.0/)
  }
})
test('Python standard library client uses same gateway',async t=>{
  const m=await gateway(t), run=await fixture(t,m)
  const script=`from handrail_lease import create_lease_client
c=create_lease_client()
c.capacity()
lease=c.lease("codex",consumer_ref="python")
c.renew(lease["lease_id"], slots=2)
c.release(lease["lease_id"], exit_code=0)`
  assert.equal((await run(['-c',script],'python3').done).code,0)
  assert.deepEqual(m.calls.map(c=>c.path),['/v1/capacity','/v1/leases','/v1/leases/abc/renew','/v1/leases/abc/release'])
  assert.equal(m.calls[1].key,'python/lease')
})
test('exec redacts credentials split across output chunks',async t=>{
  const m=await gateway(t),run=await fixture(t,m)
  const script="const s=process.env.HANDRAIL_LEASE_TOKEN;process.stderr.write(s.slice(0,5));setTimeout(()=>process.stderr.write(s.slice(5)),40)"
  const {code,stderr}=await run(['dist/cli.js','exec','active','--',process.execPath,'-e',script]).done
  assert.equal(code,0)
  assert.equal(stderr,'[redacted]')
})

test('workload readiness never creates a lease or sends evidence',async t=>{
  const g=await gateway(t)
  g.status={workload:'review',provider:'codex',model:'model-A',free_slots:0,
    windows:[],reason:'workload_unavailable',retry_at:null}
  assert.deepEqual(await g.client.workload('review'),g.status)
  assert.deepEqual(g.calls,[{path:'/v1/workloads/review',body:undefined,key:undefined}])
  await assert.rejects(g.client.workload('../providers'),TypeError)
  await assert.rejects(g.client.workload('other'),/Invalid workload response/)
})
test('pinned routes reject fallback at acquisition and renewal',async t=>{
  const g=await gateway(t)
  const route={workload:'review',provider:'codex',model:'model-A',consumerRef:'c1'}
  await assert.rejects(g.client.lease(route),sdk.LeaseError)
  await assert.rejects(g.client.lease({...route,provider:'active'}),TypeError)
  g.workload='review'
  let lost=false
  const lease=await g.client.lease(route,{onLost:()=>{lost=true}})
  try {
    assert.equal(g.calls.at(-1).key,'review/c1/lease')
    await lease.renew()
    assert.equal(g.calls.at(-1).body.workload,'review')
    await assert.rejects(lease.renew({workload:'other'}),TypeError)
    g.provider='claude_code'
    await assert.rejects(lease.renew(),sdk.LeaseError)
    assert.equal(lost,true)
  } finally { await lease.release() }
})
