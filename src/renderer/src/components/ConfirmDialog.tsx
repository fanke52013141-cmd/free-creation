// 统一确认弹窗：ModalShell S 档封装，替代 window.confirm。
// API 保持 useConfirmStore 不变（全应用 30 个调用点零改动）。
// 视觉走弹窗统一规范：S 400px / 语义图标 / 右上关闭钮 / 底部右对齐按钮。
import { useRef,useState } from 'react'
import { useConfirmStore } from '../stores/confirm'
import { ModalShell } from './ModalShell'
import type { AdoptionPreview } from '@shared/agent-flow/coordination'
function adoptionMediaUrl(path:string):string {
  return 'media:///'+path.split('/').map(encodeURIComponent).join('/')
}
import { modalBtn } from './modal-btn'

export function ConfirmDialog(): React.JSX.Element | null {
  const options = useConfirmStore((s) => s.options)
  const resolve = useConfirmStore((s) => s.resolve)
  const cancelRef = useRef<HTMLButtonElement>(null)
  const confirmRef = useRef<HTMLButtonElement>(null)

  const [loaded,setLoaded]=useState<{options:typeof options;items:Record<string,boolean>}>({options:null,items:{}})
  if (!options) return null
  const preview=options.adoptionPreview
  const mediaReady=!preview||preview.values.every((v,i)=>v.kind==='text'||v.kind==='markdown'||v.kind==='json'||
    (loaded.options===options&&loaded.items[preview.digest+':'+i]===true))
  const mark=(i:number,ok:boolean):void=>setLoaded(old=>({options,items:{...(old.options===options?old.items:{}),[preview!.digest+':'+i]:ok}}))

  // 危险操作默认聚焦「取消」，避免键盘误触直接执行不可恢复动作。
  const initialFocusRef = options.danger || preview || options.confirmText==='采用并继续' ? cancelRef : confirmRef

  return (
    <ModalShell
      size={preview?"l":"s"}
      layer="confirm"
      title={options.title}
      icon={options.danger ? 'warning' : 'info'}
      danger={options.danger}
      onClose={() => resolve(false)}
      initialFocusRef={initialFocusRef}
      footer={
        <>
          <button
            ref={cancelRef}
            type="button"
            className={modalBtn('secondary')}
            onClick={() => resolve(false)}
          >
            {options.cancelText ?? '取消'}
          </button>
          <button
            ref={confirmRef}
            type="button"
            className={modalBtn(options.danger ? 'danger' : 'primary')}
            disabled={!mediaReady}
            onClick={() => {if(mediaReady)resolve(true)}}
          >
            {options.confirmText ?? '确定'}
          </button>
        </>
      }
    >
      {preview?<AdoptionCandidates preview={preview} mark={mark} ready={mediaReady}/>:null}
      {options.message ? <p className={'modal-shell-message'+(options.confirmText==='采用并继续'?' adoption-external-message':'')}>{options.message}</p> : null}
    </ModalShell>
  )
}

function AdoptionCandidates({preview,mark,ready}:{preview:AdoptionPreview;mark:(i:number,ok:boolean)=>void;ready:boolean}):React.JSX.Element {
  return <div className="adoption-candidates" data-adoption-preview={preview.digest}>
    <p>子任务：{preview.binding.childTaskId} · 第 {preview.binding.round} 轮</p>
    {preview.values.map((v,i)=>{
      const ref=preview.binding.candidates[i].ref
      return <section key={i}>
        <div>{i+1}. {ref.sourceNodeId}/{ref.sourcePortId}</div>
        <div>资产 {ref.assetId} · 版本 {ref.versionId}</div>
        {v.kind==='text'||v.kind==='markdown'?<pre>{v.text}</pre>:v.kind==='json'?<pre>{JSON.stringify(v.data,null,2)}</pre>:
          v.kind==='image'?<img alt="候选图片" src={adoptionMediaUrl(v.mediaPath)} onLoad={()=>mark(i,true)} onError={()=>mark(i,false)}/>:
          v.kind==='video'?<video controls preload="auto" src={adoptionMediaUrl(v.mediaPath)} onLoadedData={()=>mark(i,true)} onError={()=>mark(i,false)}/>:
          v.kind==='audio'?<audio controls preload="auto" src={adoptionMediaUrl(v.mediaPath)} onLoadedData={()=>mark(i,true)} onError={()=>mark(i,false)}/>:null}
      </section>
    })}
    <p>继续后：{preview.binding.downstream.join('、')||'完成本阶段'}</p>
    {!ready?<p role="status">媒体尚未完整载入，无法采用。</p>:null}
  </div>
}
