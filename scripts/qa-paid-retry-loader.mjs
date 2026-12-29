// Development-only resolution adapter for repository baselines. No app functions replaced.
import {registerHooks} from 'node:module'
import {existsSync} from 'node:fs'
import {pathToFileURL,fileURLToPath} from 'node:url'
import {resolve,join} from 'node:path'
registerHooks({resolve(spec,ctx,next){
 if(spec==='@free-creation/model-contracts') return next(pathToFileURL(resolve(process.env.FC_QA_SOURCE||'.','packages/model-contracts/src/index.ts')).href,ctx)
 if(spec==='zod'&&process.env.FC_QA_ZOD)return next(pathToFileURL(process.env.FC_QA_ZOD).href,ctx)
 if(spec.startsWith('@shared/'))spec=pathToFileURL(resolve('src/shared',spec.slice(8))).href
 if((spec.startsWith('.')||spec.startsWith('file:'))&&ctx.parentURL){
  const path=fileURLToPath(new URL(spec,ctx.parentURL))
  for(const alt of [path+'.ts',join(path,'index.ts')])if(existsSync(alt))return next(pathToFileURL(alt).href,ctx)
 }
 return next(spec,ctx)
}})
