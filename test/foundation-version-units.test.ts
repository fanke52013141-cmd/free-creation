import {execFileSync} from 'node:child_process'
import {mkdtempSync,readFileSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {it,expect,vi} from 'vitest'
import {parseVideoFrameConfig} from '../src/shared/video-transform'
import {closeDb} from '../src/main/store/db'
import {createProject} from '../src/main/store/projects.repo'
import {getMediaAbsPath,saveBufferAsset} from '../src/main/store/media.repo'
import {transformVideoFrame} from '../src/main/media/video-transform'
vi.mock('../src/main/media/vad-silero',()=>({sileroVadAvailable:async()=>({available:false,message:'not used'})}))
it('N04 version-specific frame units keep 1200 milliseconds in v1, while only v2 first-frame mode may ignore that time',async()=>{
  const old=process.env.CANVAS_DATA_DIR,dir=mkdtempSync(join(tmpdir(),'fc-v2-ms-'));process.env.CANVAS_DATA_DIR=dir
  try{
    const p=createProject('synthetic frame units'),file=join(dir,'red-then-blue.mp4')
    execFileSync('ffmpeg',['-hide_banner','-loglevel','error','-f','lavfi','-i','color=c=red:s=96x64:r=25:d=2','-vf',"drawbox=x=0:y=0:w=iw:h=ih:color=blue:t=fill:enable='gte(t,1)'",'-threads','1','-c:v','libx264',file])
    const a=await saveBufferAsset(p.id,readFileSync(file),'.mp4','fixture')
    for(const [version,requested,expected,blue] of [[1,'first','custom',true],[2,'first','first',false],[2,'custom','custom',true]] as const){
      const config=parseVideoFrameConfig(JSON.stringify({version,mode:requested,timeMs:1200,format:'png'}))
      expect(config).toMatchObject({version:2,mode:expected,timeMs:1200})
      const frame=await transformVideoFrame({projectId:p.id,sourceMediaId:a.id,config})
      const [r,g,b]=execFileSync('ffmpeg',['-hide_banner','-loglevel','error','-i',getMediaAbsPath(frame.path)!,'-frames:v','1','-vf','scale=1:1','-threads','1','-pix_fmt','rgb24','-f','rawvideo','pipe:1'])
      expect(g).toBeLessThan(20);expect(blue?b:r).toBeGreaterThan(220);expect(blue?r:b).toBeLessThan(20)
    }
  }finally{closeDb();if(old===undefined)delete process.env.CANVAS_DATA_DIR;else process.env.CANVAS_DATA_DIR=old;rmSync(dir,{force:true,recursive:true})}
},30_000)
