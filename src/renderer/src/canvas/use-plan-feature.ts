import {useEffect,useMemo,useState} from 'react'
/** Host is authoritative; missing/stale/closed feature reads can never reveal the composer
 * or enable a pending plan's confirm button. Ordinary graph previews are not gated. */
export function usePlanFeature(projectId:string,observe=true):boolean{
 const scope=useMemo(()=>({projectId,observe}),[projectId,observe])
 const [enabled,setEnabled]=useState<typeof scope | null>(null)
 useEffect(()=>{
   if(!scope.observe)return
   let mounted=true,seq=0
   const read=async(): Promise<void>=>{
    const current=++seq
    try{
      const result=await window.api.flowStageFeature?.({projectId:scope.projectId})
      if(mounted&&seq===current)setEnabled(result?.ok&&result.data.enabled?scope:null)
    }catch{if(mounted&&seq===current)setEnabled(null)}
   }
   const wake=(): void=>{if(!document.hidden)void read()}
   // The setting is per-project. Recheck when window becomes active and while visible;
   // a trusted main-process decision is still rechecked at claim/admission.
   window.addEventListener('focus',wake)
   document.addEventListener('visibilitychange',wake)
   void read()
   const timer=setInterval(wake,3000)
   return()=>{mounted=false;clearInterval(timer);window.removeEventListener('focus',wake);document.removeEventListener('visibilitychange',wake)}
 },[scope])
 return observe&&enabled===scope
}
