// @vitest-environment jsdom
import { it, vi } from 'vitest'
import { mkdtempSync,rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { closeDb } from '../src/main/store/db'
import { materializePelican } from './helpers/pelican-qa-materialize'
it('D0 pelican-01: actual validate → compile → propose → renderer apply/save → host confirm; reopen has 5 stages/3 private tools/9 wires',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'af-pelican-build-'))
  vi.stubEnv('CANVAS_DATA_DIR',dir)
  try{await materializePelican(undefined,closeDb)}
  finally{closeDb();vi.restoreAllMocks();vi.unstubAllEnvs();vi.unstubAllGlobals();rmSync(dir,{recursive:true,force:true})}
},30000)
