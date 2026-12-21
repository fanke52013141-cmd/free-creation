// Real desktop gateways + OpenAI-compatible image SDK, Pi agent and audio HTTP.
// Only account lookup, asset storage and the vendor itself are fixtures.
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { expect, it, vi } from 'vitest'
import { generateAudioToAsset } from '../src/main/gateway/audio'
import { startChat } from '../src/main/gateway/chat'
import { generateImageToAsset } from '../src/main/gateway/image'
import { withPendingGenerationRequest, cancelPendingGenerationRequest, configureGenerationAdmission } from '../src/main/gateway/generation-admission'

const local = vi.hoisted(() => ({ url: '' }))
vi.mock('electron', () => ({ app: { getAppPath: () => process.cwd() } }))
vi.mock('../src/main/gateway/providers.repo', () => ({
  getProvider: async (id: string) => ({ id, specId: 'openai', name:id, baseURL:local.url + '/' + id + '/v1', apiKey:'fixture-only', headers:{}, models:[] })
}))
vi.mock('../src/main/store/media.repo', () => ({
  saveBufferAsset: async (_project: string, buf:Buffer, ext:string) => {
    if (!buf.length) throw new Error('empty fixture asset')
    return {id:'asset',mime:ext === '.mp3' ? 'audio/mpeg' : 'image/png',path:'projects/p/media/result' + ext}
  }
}))

const png='iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAAABHNCSVQICAgIfAhkiAAAAAFzUkdCAK7OHOkAAAAvSURBVFiF7c4xAQAwDIAwNv+eWxl9ggHypqbD/uUcAAAAAAAAAAAAAAAAAACgagEw4wI+0ujnJgAAAABJRU5ErkJggg=='
const sse = [ {content:'wire-ok'}, {} ].map((delta,i) => 'data: ' + JSON.stringify({
  id:'response',object:'chat.completion.chunk',created:1,model:'fixture',choices:[{index:0,delta,finish_reason:i?'stop':null}]
})+'\n\n').join('')+'data: [DONE]\n\n'

it('real image + audio + Pi AI-processing gateways obey one account/project policy at the provider wire', async () => {
  const requests:string[]=[]
  const active = new Map<string, number>(), peaks = new Map<string, number>()
  let now=0, peak=0
  let unblock!:()=>void
  const held = new Promise<void>(res=>{unblock=res})
  const server=createServer((req,res)=>{
    const [,channel,,...tail]=(req.url??'').split('/')
    const operation=tail.join('/')
    req.resume()
    req.on('end',async()=>{
      now++;peak=Math.max(peak,now)
      active.set(channel,(active.get(channel)??0)+1)
      peaks.set(channel,Math.max(active.get(channel)!,peaks.get(channel)??0))
      requests.push(channel+':'+operation)
      try {
        await held
        await new Promise(r=>setTimeout(r,4))
        if(operation==='audio/speech') { res.writeHead(200,{'content-type':'audio/mpeg'});res.end(Buffer.from([0x49,0x44,0x33,0,0])) }
        else if(operation==='images/generations') {res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify({created:1,data:[{b64_json:png}]}))}
        else if(operation==='chat/completions') {res.writeHead(200,{'content-type':'text/event-stream'});res.end(sse)}
        else {res.writeHead(400);res.end()}
      } finally {now--;active.set(channel,active.get(channel)!-1)}
    })
  })
  await new Promise<void>(r=>server.listen(0,'127.0.0.1',r))
  local.url='http://127.0.0.1:'+(server.address() as AddressInfo).port
  configureGenerationAdmission(()=>3)
  const image = (i:number) => generateImageToAsset({projectId:'P',providerId:'A',modelId:'gpt-image-1',prompt:'test '+i})
  const speech = (channel:string,signal?:AbortSignal) => generateAudioToAsset({projectId:'P',providerId:channel,modelId:'tts',text:'fixture'},signal)
  const process = () => new Promise<void>((resolve,reject)=>{
    startChat(e=>{if(e.kind==='chat-done')resolve();else if(e.kind==='chat-error')reject(Error(e.error))},{
      projectId:'P',providerId:'A',modelId:'fixture',messages:[{role:'user',content:'fixture'}],
      nodeAgent:{kind:'ai-process',nodeId:'N',mode:'text',agent:{skills:[],maxSteps:1}}
    })
  })
  const jobs:Promise<unknown>[]=[]
  try {
    jobs.push(image(0),image(1))
    await vi.waitFor(()=>expect(requests).toEqual(['A:images/generations','A:images/generations']),{timeout:12000})
    jobs.push(speech('A'),process(),image(2),speech('A'),process(),speech('B'))
    const cancelled=withPendingGenerationRequest(17,'unsent',s=>speech('A',s))
    const check=expect(cancelled).rejects.toMatchObject({code:'GENERATION_QUEUE_CANCELLED'})
    expect(cancelPendingGenerationRequest(17,'unsent')).toBe(true)
    await check
    await vi.waitFor(()=>expect(requests).toEqual(['A:images/generations','A:images/generations','B:audio/speech']),{timeout:12000})
    unblock(); await Promise.all(jobs)
    expect(peak).toBe(3);expect(peaks.get('A')).toBe(2);expect(peaks.get('B')).toBe(1)
    expect(requests.sort()).toEqual([
      'A:images/generations','A:images/generations','A:images/generations',
      'A:audio/speech','A:audio/speech','B:audio/speech','A:chat/completions','A:chat/completions'
    ].sort())
  } finally {
    unblock();await Promise.allSettled(jobs);configureGenerationAdmission(()=>4)
    await new Promise<void>(r=>{server.close(()=>r());server.closeAllConnections()})
  }
},45000)
