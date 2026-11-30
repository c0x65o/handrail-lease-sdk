#!/usr/bin/env node
import { spawn, type ChildProcess } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { constants, tmpdir } from 'node:os'
import { parseArgs, isDeepStrictEqual } from 'node:util'
import { Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { adapters, check, configure, isolatedEnv } from './adapters.js'
import { createLeaseClient, providers, LeaseError, type Lease, type Provider } from './index.js'

class CliError extends Error {}
function redactor(values: string[]) {
  const secrets = [...new Set(values.filter(Boolean))].map(s => Buffer.from(s)).sort((a,b) => b.length-a.length)
  let tail = Buffer.alloc(0)
  function filter(data: Buffer, final: boolean) {
    const parts: Buffer[] = []
    let offset = 0
    while (offset < data.length) {
      let next = data.length
      for (const secret of secrets) {
        const index = data.indexOf(secret[0], offset)
        if (index >= 0) next = Math.min(next,index)
      }
      parts.push(data.subarray(offset,next))
      offset = next
      if (next === data.length) break
      const rest = data.subarray(next)
      if (!final && secrets.some(s => rest.length < s.length && s.subarray(0,rest.length).equals(rest))) break
      const match = secrets.find(s => rest.subarray(0,s.length).equals(s))
      parts.push(match ? Buffer.from('[redacted]') : rest.subarray(0,1))
      offset += match?.length ?? 1
    }
    tail = Buffer.from(data.subarray(offset))
    return Buffer.concat(parts)
  }
  return new Transform({transform(data, _, done) {done(null, filter(Buffer.concat([tail,data]), false))},
    flush(done) {done(null, filter(tail,true))}})
}
async function main() {
  const [action, ...args] = process.argv.slice(2)
  const offline = action === 'doctor' && !process.env.HANDRAIL_AGENT_RUNTIME_URL && !process.env.HANDRAIL_AGENT_RUNTIME_TOKEN
  const client = offline ? undefined : createLeaseClient()
  if (action === 'capacity' || action === 'providers') {
    const json = JSON.stringify(await client![action](),null,2)
    console.log(json.replaceAll(process.env.HANDRAIL_AGENT_RUNTIME_TOKEN!, '[redacted]'))
    return 0
  }
  if (action !== 'exec' && action !== 'doctor') throw new CliError('Expected exec, capacity, providers or doctor')
  const home = await mkdtemp(join(tmpdir(),'handrail-lease-'))
  let lease: Lease | undefined, child: ChildProcess | undefined, code = 1
  let interrupted: NodeJS.Signals | undefined
  function signal(s: NodeJS.Signals) {
    interrupted = s
    if (child?.pid && child.exitCode === null && child.signalCode === null) {
      try { process.kill(-child.pid,s) } catch {}
    }
  }
  let termination: NodeJS.Timeout | undefined
  function stopLeaseCommand(message: string) {
    console.error(message)
    signal('SIGTERM')
    termination ??= setTimeout(() => signal('SIGKILL'), 5000).unref()
  }
  const signals = ['SIGTERM','SIGINT','SIGHUP','SIGQUIT'] as const
  for (const s of signals) process.on(s,signal)
  try {
    const catalog = await client?.providers()
    if (action === 'doctor') {
      if (offline) console.log('Offline doctor using image CLI minimums')
      let ok = true
      for (const p of providers) {
        try { console.log(check(p,catalog,isolatedEnv(home))) }
        catch (err) { console.error((err as Error).message); ok = false }
      }
      return Number(!ok)
    }
    const provider = args.shift() as Provider | 'active'
    if (provider !== 'active' && !providers.includes(provider)) throw new CliError('Expected a provider or active')
    const separator = args.indexOf('--')
    const command = separator < 0 ? [] : args.slice(separator + 1)
    const {values} = parseArgs({args: separator < 0 ? args : args.slice(0,separator), options: {
      model: {type:'string'}, slots:{type:'string'}, 'consumer-ref':{type:'string'}, purpose:{type:'string'}
    }})
    const slots = values.slots === undefined ? 1 : Number(values.slots)
    if (!Number.isSafeInteger(slots) || slots < 1) throw new CliError('--slots requires a positive integer')
    lease = await client!.lease({provider, model:values.model, slots, consumerRef:values['consumer-ref'], purpose:values.purpose, delivery:'either'}, {
      onRenew(grant) {
        if (initial && (!isDeepStrictEqual(grant.credential,initial.credential) || grant.provider !== initial.provider || grant.model !== initial.model || grant.slots_granted < initial.slots_granted)) {
          stopLeaseCommand('Lease configuration changed. Start a new exec to acquire fresh credentials.')
        }
      }, onLost() { stopLeaseCommand('Lease renewal lost') }
    })
    const initial = lease.current
    try { check(initial.provider,catalog,isolatedEnv(home)) }
    catch (err) { throw new CliError((err as Error).message) }
    const env = await configure(initial,home)
    if (interrupted) return code = 128 + constants.signals[interrupted]
    const [bin,...argv] = command.length ? command : [adapters[initial.provider].bin]
    child = spawn(bin,argv,{env,stdio:['inherit','pipe','pipe'], detached:true})
    const secrets = [process.env.HANDRAIL_AGENT_RUNTIME_TOKEN!, initial.credential.token,
      ...Object.entries(env).filter(([k]) => /TOKEN|API_KEY|SECRET|PASSWORD/.test(k)).map(([,v])=>v!)]
    const [status] = await Promise.all([
      new Promise<number>((resolve) => {
        child!.once('error', () => {console.error('Could not start command'); resolve(127)})
        child!.once('close',(n,s) => resolve(n ?? (s ? 128 + constants.signals[s] : 1)))
      }),
      pipeline(child.stdout!,redactor(secrets),process.stdout,{end:false}),
      pipeline(child.stderr!,redactor(secrets),process.stderr,{end:false})
    ])
    return code = status
  } finally {
    clearTimeout(termination)
    try { await lease?.release({exitCode:code}) }
    catch { console.error('Lease release failed') }
    finally {
      for (const s of signals) process.off(s,signal)
      await rm(home,{recursive:true,force:true})
    }
  }
}
main().then(n => {process.exitCode = n}).catch(err => {
  console.error(err instanceof LeaseError || err instanceof CliError ? err.message : 'Lease command failed. Check configuration and gateway availability.')
  process.exitCode = 1
})
