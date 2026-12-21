import { describe, expect, it } from 'vitest'
import { admitAgentModel } from '../src/main/agent-flow/admitted-model'
import type { AgentModelPort } from '../src/main/agent-flow/runtime'
import {
  GenerationAdmission, cancelPendingGenerationRequest, cancelPendingGenerationRequestsForSender,
  configureGenerationAdmission, withPendingGenerationRequest
} from '../src/main/gateway/generation-admission'
import { normalizeProjectConcurrency } from '../src/shared/engine/generation-concurrency'

function latch() {
  let resolve!: () => void
  const promise = new Promise<void>((res) => { resolve = res })
  return { promise, resolve }
}
const turn = () => new Promise<void>((res) => setTimeout(res, 0))

describe('desktop generation admission; no network and no paid provider', () => {
  it('48 mixed operations: cap 8 process / 4 project / 2 account, never drops demand', async () => {
    const gate = new GenerationAdmission()
    const releases = Array.from({ length: 48 }, latch)
    const active = new Set<number>()
    const started: number[] = []
    const peaks = [0, 0, 0]
    const calls = releases.map((release, i) => gate.run({
      projectId: 'proj' + Math.floor(i / 4) % 3, providerId: 'chan' + i % 6
    }, async () => {
      active.add(i); started.push(i)
      peaks[0] = Math.max(peaks[0], active.size)
      peaks[1] = Math.max(peaks[1], [...active].filter((j) => Math.floor(j / 4) % 3 === Math.floor(i / 4) % 3).length)
      peaks[2] = Math.max(peaks[2], [...active].filter((j) => j % 6 === i % 6).length)
      await release.promise; active.delete(i)
      return i
    }))
    await turn()
    expect(active.size).toBe(8)
    for (let i = 0; i < releases.length; i++) { releases[i].resolve(); await turn() }
    expect(await Promise.all(calls)).toEqual([...releases.keys()])
    expect(new Set(started).size).toBe(48)
    expect(peaks).toEqual([8, 4, 2])
  })

  it('FIFO per constrained lane; independent projects and providers skip saturated lanes', async () => {
    const gate = new GenerationAdmission(() => 1, 1, 8)
    const start: string[] = []
    const release = latch()
    const submit = (name:string, p:string, c:string) => gate.run({ projectId:p, providerId:c }, async () => {
      start.push(name)
      if (name === 'first') await release.promise
    })
    const jobs = [submit('first','P','A'),submit('both','P','A'),submit('same project','P','B'),submit('independent','Q','B')]
    await turn()
    expect(start).toEqual(['first','independent'])
    release.resolve()
    await Promise.all(jobs)
    expect(start).toEqual(['first','independent','both','same project'])
  })

  it('hot decrease does not kill in-flight; hot increase wakes waiters', async () => {
    let limit = 2
    const gate = new GenerationAdmission(() => limit, 8)
    const releases = Array.from({length:5},latch)
    let started = 0
    const jobs = releases.map(({promise}) => gate.run({projectId:'P',providerId:'A'}, async () => { started++; await promise }))
    await turn(); expect(started).toBe(2)
    limit = 1; gate.refresh(); releases[0].resolve(); await turn(); expect(started).toBe(2)
    limit = 4; gate.refresh(); await turn(); expect(started).toBe(5)
    releases.forEach(({resolve})=>resolve()); await Promise.all(jobs)
  })

  it('image tool inside a max-one chat works across/same providers, reserves once per project, cannot leak permits', async () => {
    for (const providerId of ['A','B']) {
      const gate = new GenerationAdmission(() => 1, 1, 1)
      const projectId = 'P', signal = new AbortController().signal
      const executed:string[] = []
      const a = gate.run({projectId, providerId:'A', signal, imageTool:{projectId,providerId}}, async () => {
        await gate.image({projectId,providerId,signal}, async () => {executed.push('image')})
        await expect(gate.image({projectId,providerId,signal}, async () => {executed.push('duplicate')})).rejects.toThrow()
        executed.push('turn return')
      })
      const b = gate.image({projectId:'Q',providerId}, async () => {executed.push('other')})
      await Promise.all([a,b]); expect(executed).toEqual(['image','turn return','other'])
    }
  })

  it('cross-window cancel is refused; cancel before dispatch yields zero sends, after grant returns false', async () => {
    const gate = new GenerationAdmission(() => 1,1,1)
    const hold = latch(), started = latch(), sent:string[] = []
    const first = withPendingGenerationRequest(11,'active',signal =>
      gate.run({projectId:'P', providerId:'A', signal}, async () => { sent.push('A'); started.resolve(); await hold.promise }))
    await started.promise
    const queued = withPendingGenerationRequest(11,'queued',signal =>
      gate.run({projectId:'P',providerId:'B',signal}, async () => { sent.push('B') }))
    expect(cancelPendingGenerationRequest(12,'queued')).toBe(false)
    expect(cancelPendingGenerationRequest(11,'active')).toBe(false)
    expect(cancelPendingGenerationRequest(11,'queued')).toBe(true)
    await expect(queued).rejects.toMatchObject({code:'GENERATION_QUEUE_CANCELLED'})
    hold.resolve(); await first
    expect(sent).toEqual(['A'])
    expect(cancelPendingGenerationRequest(11,'queued')).toBe(false)
  })

  it('window close removes its waits including preflight; preserves sent work and other windows', async () => {
    const gate = new GenerationAdmission(()=>1,1,1)
    const hold = latch(), prepared = latch(), sent:string[]=[]
    const run = (windowId:number,id:string,wait?:Promise<void>) =>
      withPendingGenerationRequest(windowId,id,async signal=>{
        if (wait) await wait
        return gate.run({projectId:'P',providerId:'A',signal},async()=>{sent.push(id); if (id==='A') await hold.promise})
      })
    const a=run(1,'A'); await turn()
    const b=run(1,'B'); const c=run(1,'C',prepared.promise); const d=run(2,'D')
    const aborted=Promise.allSettled([b,c])
    expect(cancelPendingGenerationRequestsForSender(1)).toBe(2)
    prepared.resolve(); hold.resolve(); await Promise.all([a,d]); expect((await aborted).map(x=>x.status)).toEqual(['rejected','rejected'])
    expect(sent).toEqual(['A','D'])
  })

  it('no leaked capacity after upstream exception or broken settings reader',async()=>{
    let bad=true
    const gate = new GenerationAdmission(()=>{if(bad) throw Error('unreadable'); return 1},1,1)
    const id={projectId:'P',providerId:'A'}
    await expect(gate.run(id,async()=>1)).rejects.toThrow('unreadable')
    bad=false
    await expect(gate.run(id,async()=>{throw Error('upstream')})).rejects.toThrow('upstream')
    await expect(gate.run(id,async()=>1)).resolves.toBe(1)
  })

  it('native model operations share the same project and provider slots and preserve arguments',async()=>{
    configureGenerationAdmission(()=>1)
    const signal = new AbortController().signal
    const hold=latch(), calls:string[]=[]
    const port=admitAgentModel({
      discuss: async(goal,_history,msg,s,draft)=>{expect(s).toBe(signal); calls.push(goal+msg+draft); await hold.promise;return 'reply'},
      build: async()=>{calls.push('build');return {}}
    } as Required<AgentModelPort>,'P','A')
    try {
      const d=port.discuss('G',[],'M',signal,'D')
      const b=port.build({} as never, signal)
      await turn(); expect(calls).toEqual(['GMD']);hold.resolve(); await Promise.all([b,d]);expect(calls).toEqual(['GMD','build'])
    } finally { hold.resolve();configureGenerationAdmission(()=>4) }
  })

  it('invalid settings cannot disable or exceed protection',()=>{
    for (const v of [0,9,1.1,'2.1','02',null,undefined,{},NaN,Infinity]) expect(normalizeProjectConcurrency(v)).toBe(4)
    expect(normalizeProjectConcurrency('8')).toBe(8)
  })
})
