import { useEffect, useRef, useState, type JSX } from 'react'
import type { FlowGraphSource } from '@shared/agent-flow/flow-definition'
import type {MethodChoice,MethodImportInput,MethodInspectReply,MethodPackage,Slot} from '@shared/agent-flow/method-contracts'
const ensureCanvasSaved=async(id:string): Promise<void>=>(await import('./flow-asset-actions')).ensureCanvasSaved(id)

const MAX_PACKAGE=1024*1024, PAGE=12
const fieldNames:Record<string,string>={name:'名称',goal:'目标',title:'标题',completion:'完成条件',description:'说明',
  modelDefinitionId:'对话模型',expectedModelKey:'处理模型',featureKey:'处理功能',instructions:'方法说明',path:'输入字段路径',
  template:'文本模板',purpose:'使用目的',field:'字段',value:'条件值',question:'问题'}
const kindNames:Record<Slot['kind'],string>={text:'内容',model:'模型',method:'本地方法',field:'字段',condition:'条件',feature:'功能'}
function slotLabel(s:Slot):string{
  const node=/^nodes\.(\d+)\./.exec(s.field), role=/^roles\.(\d+)\./.exec(s.field)
  return (node?'步骤 '+(1+Number(node[1])):'')+(role?'角色 '+(1+Number(role[1])):'')+
    ((node||role)?' · ':'')+(fieldNames[s.field.split('.').at(-1)!]??kindNames[s.kind])
}
function menu(s:Slot,o:MethodInspectReply['options']):MethodChoice[]|null{
  if(s.kind==='model')return s.field.endsWith('expectedModelKey')?o.processors:o.agents
  if(s.kind==='method')return o.methods
  if(s.kind==='feature')return o.features
  return null
}
const messages:Record<string,string>={WORKSPACE_DISABLED:'本项目未开启阶段工作区。',FLOW_PROJECT_INACTIVE:'请先打开并保存目标画布。',METHOD_TARGET_BINDING_UNAVAILABLE:'所选模型、处理功能或验证状态已变化，请重新选择。',METHOD_PACKAGE_INVALID:'方法包版本、内容或能力契约不一致，未导入。',METHOD_PACKAGE_LIMIT:'方法包超出大小限制。',METHOD_INVALID_INPUT:'方法包格式或绑定值无效。',SKILL_MISSING:'目标项目缺少所需的本地方法。',SKILL_CONTENT_INVALID:'目标方法内容与固定版本不符。',AGENT_MODEL_TOOL_UNVERIFIED:'该模型尚未验证工具调用。',AGENT_MODEL_UNAVAILABLE:'目标模型不可用。',REQUEST_ID_CONFLICT:'同一预览已有不同绑定，请重新选择方法包。'}
function message(code:string): string{return messages[code]??('操作未完成（'+code+'）。')}
function download(p:MethodPackage): void{
 const href=URL.createObjectURL(new Blob([JSON.stringify(p)],{type:'application/json'}))
 const a=document.createElement('a');a.href=href;a.download='flow-method-'+p.contentHash.slice(7,19)+'.json'
 document.body.append(a);a.click();a.remove();window.setTimeout(()=>URL.revokeObjectURL(href),1000)
}
function convert(s:Slot,raw:string,info:MethodInspectReply):MethodImportInput['bindings'][string]{
 if(s.kind==='method'){
   const m=info.options.methods.find(m=>m.id===raw)
   if(!m)throw Error('请为'+slotLabel(s)+'选择已安装的方法。')
   return m.pin
 }
 if(s.kind==='condition'){
   let value:unknown
   try{value=JSON.parse(raw)}catch{throw Error('条件值须为 JSON 标量，例如 true、2 或 "待确认"。')}
   if(value===null || typeof value==='boolean'||typeof value==='string'||(typeof value==='number'&&Number.isFinite(value)))return value
   throw Error('条件值须为文本、数字、布尔值或 null。')
 }
 if(!raw.trim() && s.kind!=='field')throw Error('请填写'+slotLabel(s)+'。')
 return raw
}
export function FlowMethodTransfer({projectId,pin}:{projectId:string;pin?:FlowGraphSource}):JSX.Element{
 const [exported,setExported]=useState<MethodPackage|null>(null),[info,setInfo]=useState<MethodInspectReply|null>(null)
 const [entries,setEntries]=useState<Record<string,string>>({}),[page,setPage]=useState(0),[notice,setNotice]=useState('')
 const [busy,setBusy]=useState(false),[done,setDone]=useState(false)
 const alive=useRef(true),generation=useRef(0),lock=useRef(false),intent=useRef<string|null>(null)
 useEffect(()=>{alive.current=true;return ()=>{alive.current=false;++generation.current}},[])
 const pending=info?.methodPackage.slots.filter(s=>!Object.hasOwn(entries,s.id)||(s.kind!=='field'&&!entries[s.id].trim())).length??0
 const act=async(fn:(current:()=>boolean)=>Promise<void>): Promise<void>=>{
   if(lock.current)return
   const seq=++generation.current,current=(): boolean=>alive.current&&generation.current===seq
   lock.current=true;setBusy(true);setNotice('')
   try{await fn(current)}catch(e){if(current())setNotice(e instanceof Error?e.message:'操作未完成，请核对当前画布。')}
   finally{if(current())setBusy(false);lock.current=false}
 }
 const doExport=(): Promise<void>=>act(async current=>{
   if(!pin)return
   const out=await window.api.exportFlowMethod({projectId,definitionId:pin.definitionId,version:pin.version,contentHash:pin.contentHash})
   if(!current())return
   if(!out.ok)throw Error(message(out.error.code))
   setExported(out.data)
 })
 const openFile=(file:File): Promise<void>=>act(async current=>{
   setInfo(null);setEntries({});setPage(0);setDone(false);intent.current=null
   if(file.size===0||file.size>MAX_PACKAGE)throw Error('请选择不超过 1 MiB 的方法包 JSON 文件。')
   let value:unknown
   try{value=JSON.parse(await file.text())}catch{throw Error('不是有效的 JSON 文件。')}
   if(!current())return
   await ensureCanvasSaved(projectId)
   if(!current())return
   const reply=await window.api.inspectFlowMethod({projectId,methodPackage:value as MethodPackage})
   if(!current())return
   if(!reply.ok)throw Error(message(reply.error.code))
   setInfo(reply.data)
 })
 const preview=(): Promise<void>=>act(async current=>{
   if(!info||pending||done)return
   const bindings=Object.fromEntries(info.methodPackage.slots.map(s=>[s.id,convert(s,entries[s.id],info)]))
   const requestId=intent.current??(intent.current=crypto.randomUUID())
   await ensureCanvasSaved(projectId); if(!current())return
   const response=await window.api.importFlowMethodPreview({projectId,methodPackage:info.methodPackage,bindings,requestId})
   if(!current())return
   if(!response.ok)throw Error(message(response.error.code))
   setDone(true);setNotice('方法已生成建图预览，尚未落画布。请在画布预览中核对并决定是否采用。')
 })
 const change=(id:string,value:string): void=>{intent.current=null;setEntries(prev=>({...prev,[id]:value}))}
 return <details className="fo-method-transfer"><summary>流程方法包</summary>
   {pin&&<div><button type="button" className="fo-btn" disabled={busy} onClick={()=>void doExport()}>预览导出内容 · v{pin.version}</button>
   {exported&&<><p>{exported.template.nodes.length} 个步骤 · {exported.slots.length} 个待绑定项</p>
     <textarea readOnly aria-label="实际导出 JSON" value={JSON.stringify(exported)} rows={5}/>
     <button type="button" className="fo-btn" onClick={()=>download(exported)}>下载此方法包</button></>}</div>}
   <label>导入到当前项目<input type="file" accept=".json,application/json" disabled={busy} onChange={e=>{const file=e.currentTarget.files?.[0];e.currentTarget.value='';if(file)void openFile(file)}}/></label>
   {info&&<fieldset disabled={busy||done}><legend>为本项目绑定 · 还差 {pending} 项</legend>
     {info.methodPackage.slots.slice(page*PAGE,(page+1)*PAGE).map(s=>{
       const options=menu(s,info.options)
       return <label key={s.id}>{slotLabel(s)} <small>{s.field}</small>
       {options?<select aria-label={s.field} value={entries[s.id]??''} onChange={e=>change(s.id,e.currentTarget.value)}><option value="">{options.length?'请选择':'缺少可用选项，请先在设置中配置并重新打开方法包'}</option>{options.map(o=><option key={o.id} value={o.id}>{o.label}</option>)}</select>
        :<input aria-label={s.field} value={entries[s.id]??''} maxLength={s.kind==='field'?512:8192} onChange={e=>change(s.id,e.currentTarget.value)} placeholder={s.kind==='condition'?'例如 true 或 "通过"':undefined}/>}
       {s.kind==='field'&&!Object.hasOwn(entries,s.id)&&<button type="button" className="fo-btn" onClick={()=>change(s.id,'')}>使用根字段</button>}</label>
     })}
     {info.methodPackage.slots.length>PAGE&&<div><button type="button" className="fo-btn" disabled={page===0} onClick={()=>setPage(v=>v-1)}>上一页</button> {page+1}/{Math.ceil(info.methodPackage.slots.length/PAGE)} <button type="button" className="fo-btn" disabled={(page+1)*PAGE>=info.methodPackage.slots.length} onClick={()=>setPage(v=>v+1)}>下一页</button></div>}
     <button type="button" className="fo-btn" disabled={pending>0||done} onClick={()=>void preview()}>生成建图预览</button>
   </fieldset>}
   {notice&&<p role="status">{notice}</p>}
 </details>
}
