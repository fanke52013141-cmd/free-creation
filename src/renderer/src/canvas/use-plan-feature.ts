import {useEffect,useState} from 'react'
/** Host is authoritative; missing/stale/closed feature reads can never reveal the composer
 * or enable a pending plan's confirm button. Ordinary graph previews are not gated. */
export function usePlanFeature(projectId:string,observe=true):boolean{
 const [enabled,setEnabled]=useState('')
 useEffect(()=>{
   setEnabled('')
   if(!observe)return
   let mounted=true,seq=0
   const read=async()=>{
    const current=++seq
    try{
      const result=await window.api.flowStageFeature?.({projectId})
      if(mounted&&seq===current)setEnabled(result?.ok&&result.data.enabled?projectId:'')
    }catch{if(mounted&&seq===current)setEnabled('')}
   }
   const wake=()=>{if(!document.hidden)void read()}
   // The setting is per-project. Recheck when window becomes active and while visible;
   // a trusted main-process decision is still rechecked at claim/admission.
   window.addEventListener('focus',wake)
   document.addEventListener('visibilitychange',wake)
   void read()
   const timer=setInterval(wake,3000)
   return()=>{mounted=false;clearInterval(timer);window.removeEventListener('focus',wake);document.removeEventListener('visibilitychange',wake)}
 },[projectId,observe])
 return observe&&enabled===projectId
}
