'use strict'
const fs=require('node:fs'),{basename}=require('node:path'),{execFileSync}=require('node:child_process')
const {profile,archiveName}=require('./profiles.cjs')
const SHA=/^[0-9a-f]{40}$/
const REPO='fanke52013141-cmd/free-creation', REF='refs/heads/lite/portable-20261224'
function managedDraft(release){
  if(!release || release.draft!==true || !Number.isSafeInteger(release.id) || release.id<=0 || !SHA.test(release.target_commitish||''))return false
  const sha=release.target_commitish,short=sha.slice(0,12)
  return release.tag_name==='lite-portable-'+short && release.name==='Free Creation Lite · '+short &&
    typeof release.body==='string' && release.body.split(/\r?\n/)[0]==='内测便携包（非公开草稿），来源提交：'+sha
}
function verifiedCurrent(release,sha,expected){
  if(!managedDraft(release)||release.target_commitish!==sha||!Array.isArray(release.assets)||release.assets.length!==4||expected.length!==4)return false
  const names=new Set(expected.map(e=>e.name))
  if(names.size!==4 || new Set(release.assets.map(a=>a.name)).size!==4)return false
  return expected.every(e=>release.assets.some(a=>a.name===e.name && a.state==='uploaded' && a.size===e.size && a.digest==='sha256:'+e.sha256))
}
function expectedFromPrepared(args,sha){
  const names=new Set()
  const result=args.slice(-4).map(zip=>{
    const r=JSON.parse(fs.readFileSync(zip.slice(0,-4)+'.json','utf8'))
    const name=basename(zip)
    if(r.sourceSha!==sha||r.nativeExtractedAcceptance!=='passed'||r.filename!==name||!Number.isSafeInteger(r.archiveBytes)||r.archiveBytes<=0||!/^[0-9a-f]{64}$/.test(r.sha256||''))throw Error('Unverified prepared archive: '+name)
    names.add(name);return {name,size:r.archiveBytes,sha256:r.sha256}
  })
  for(const p of ['lite-image','lite-media'])for(const host of ['windows-x64','macos-arm64'])if(!names.has(archiveName(profile(p),host,sha)+'.zip'))throw Error('Incomplete prepared archive set')
  return result
}
function githubApi(repo,branch){
  const api=(...args)=>JSON.parse(execFileSync('gh',['api',...args],{encoding:'utf8',stdio:['ignore','pipe','inherit'],maxBuffer:32*1024*1024}))
  return {
    list:()=>api('--paginate','--slurp',`repos/${repo}/releases?per_page=100`).flat(),
    get:id=>api(`repos/${repo}/releases/${id}`),
    head:()=>api(`repos/${repo}/git/ref/heads/${branch}`).object.sha,
    ancestor:(old,head)=>execFileSync('gh',['api',`repos/${repo}/compare/${old}...${head}?per_page=1`,'--jq','.status'],{encoding:'utf8',stdio:['ignore','pipe','inherit']}).trim()==='ahead',
    remove:id=>execFileSync('gh',['api','--method','DELETE',`repos/${repo}/releases/${id}`],{stdio:'inherit'})
  }
}
/** Prune only old, repository-generated draft Releases on this exact branch lineage.
 * No tags/refs, published releases, or action artifacts are ever deleted. The
 * new four-package draft must be independently read back before each mutation.
 */
function pruneVerifiedDrafts({repo,ref,sha,event,expected},api){
  if(repo!==REPO||ref!==REF||event!=='push'||!SHA.test(sha||''))throw Error('Release retention outside authorized branch')
  const assertHead=()=>{if(api.head()!==sha)throw Error('Branch advanced; retaining older drafts')}
  assertHead()
  const all=api.list(), matches=all.filter(r=>verifiedCurrent(r,sha,expected))
  if(matches.length!==1||all.filter(r=>managedDraft(r)&&r.target_commitish===sha).length!==1)throw Error('New exact four-ZIP draft not uniquely verified; retaining older drafts')
  const keep=matches[0]
  const old=all.filter(r=>managedDraft(r)&&r.id!==keep.id&&r.target_commitish!==sha&&api.ancestor(r.target_commitish,sha))
  const removed=[]
  for(const candidate of old){
    assertHead()
    if(!verifiedCurrent(api.get(keep.id),sha,expected))throw Error('New draft changed; stopping cleanup')
    const now=api.get(candidate.id)
    if(!managedDraft(now)||now.target_commitish!==candidate.target_commitish||now.id!==candidate.id)throw Error('Old draft identity changed; stopping cleanup')
    assertHead()
    api.remove(now.id);removed.push(now.id)
  }
  assertHead()
  const final=api.list()
  if(!verifiedCurrent(final.find(r=>r.id===keep.id),sha,expected)||removed.some(id=>final.some(r=>r.id===id)))throw Error('Release cleanup verification failed')
  const remaining=final.filter(r=>managedDraft(r) && (r.target_commitish===sha||api.ancestor(r.target_commitish,sha)))
  if(remaining.length!==1||remaining[0].id!==keep.id)throw Error('Old managed drafts remain on this branch')
  return {kept:keep.id,removed,remainingManaged:1}
}
module.exports={managedDraft,verifiedCurrent,expectedFromPrepared,githubApi,pruneVerifiedDrafts,REPO,REF}
