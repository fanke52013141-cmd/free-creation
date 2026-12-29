"""Extract original, pinned, reviewed PowerShell blocks. Run only in an isolated *source* clone."""
from foundation_evidence import *
def ps(s):return "'"+str(s).replace("'","''")+"'"
def make(manual,repo,kind):
    data=Path(manual).read_bytes();require(sha(data)==MANUAL,'wrong manual')
    text=data.decode('utf-8-sig').replace('\r\n','\n')
    b=re.findall(r'(?ms)^\x60{3}powershell[^\n]*\n(.*?)^\x60{3}[ \t]*$',text)
    require(len(b)==12,'unexpected handout')
    b[0]='Set-Location -LiteralPath '+ps(Path(repo).resolve())+'\n$manual = '+ps(Path(manual).resolve())+'\n'+ '\n'.join(b[0].splitlines()[2:])
    if kind=='baseline':return '\n'.join([b[i] for i in [0,1,2,9,10,3]])
    build=b[6].split('function Get-ProtocolBuild',1)[1].split('\n$buildStamp=',1)[0]
    return '\n'.join([b[i] for i in [0,9,10]])+'\nfunction Get-ProtocolBuild'+build+'\n'+PS
PS=r"""
# No synthetic pass, case rows or logs are kept in the product acceptance session.
$ErrorActionPreference='Stop'
function Reject([string]$Name,[scriptblock]$Action,[string]$Expected) {
  $caught=$null;try{ &$Action | Out-Null }catch{ $caught=$_.Exception.Message }
  if(-not $caught -or $caught -notmatch $Expected){throw "unexpected $Name [$caught]"}
  Write-Output ("OK "+$Name+": "+$caught)
}
Assert-ProtocolKeys $requiredKeys $requiredKeys
Write-Output "OK canonical: $($ids.Count) / $($requiredKeys.Count)"
Reject 'blank 418' { Test-ProtocolEvidence } '418'
foreach($id in @('H08','E7')){ Reject "missing $id" {Assert-ProtocolKeys $ids @($ids|Where-Object {$_ -cne $id})} '重复' }
Reject 'replacement' {Assert-ProtocolKeys $ids @($ids|ForEach-Object {if($_ -ceq 'H08'){'H99'}else{$_}})} '重复'
Reject 'duplicate' {Assert-ProtocolKeys $ids @($ids|ForEach-Object {if($_ -ceq 'H08'){'H07'}else{$_}})} '重复'
Reject 'missing channel' {Assert-ProtocolKeys $requiredKeys @($requiredKeys|Where-Object {$_ -notlike 'H01/MCP/*'})} '重复'
$sandbox=[IO.Path]::Combine([IO.Path]::GetTempPath(),'synthetic-checker-only-'+[guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $sandbox|Out-Null
$qa=$sandbox
Set-Content -LiteralPath (Join-Path $qa 'fixture.txt') -Value 'synthetic checker control only; not product evidence'
$synth = @(New-ProtocolMatrix $batch)
foreach($s in $synth){
  $s.结论='通过'; $s.证据路径='fixture.txt'
  foreach($field in @('适用版本','修复前','实际及次数','证据层级','测试或操作记录')){$s.$field='SYNTHETIC CHECKER ONLY'}
}
function WithSheet([string]$Name,[string]$Field,[string]$Value) {
  $path=Join-Path $qa ($Name+'.csv')
  $original=$synth[0].$Field
  try{$synth[0].$Field=$Value;$synth|Export-Csv -LiteralPath $path -Encoding utf8BOM
      if($Name -eq 'control'){Test-ProtocolEvidence -Path $path;Write-Output 'OK synthetic-only positive'}
      else {Reject $Name {Test-ProtocolEvidence -Path $path} '1 行'}
  }finally{$synth[0].$Field=$original}
}
WithSheet 'control' '结论' '通过'
WithSheet 'wrong-candidate' '候选' 'foreign'
WithSheet 'wrong-manual' '手册摘要' 'foreign'
WithSheet 'missing-evidence' '证据路径' 'absent'
WithSheet 'skip' '结论' '跳过'
WithSheet 'changed-definition' '预期' 'different'
foreach($name in @('CANVAS_AGENT_DESKTOP_BUILD_DIR','CANVAS_LOCAL_AGENT_INSTALL_ROOT')){
  try{[Environment]::SetEnvironmentVariable($name,(Join-Path $qa 'absent'));Reject $name {Get-ProtocolBuild} '构建来源'}
  finally{[Environment]::SetEnvironmentVariable($name,$null)}
}
# Isolated clone only. Temporary tracked-by-Git-discovery fixture preserves the original file tree.
$sentinel=Join-Path $repo ('protocol-mutation-'+[guid]::NewGuid().ToString('N')+'.txt')
try{Set-Content -LiteralPath $sentinel -Value 'synthetic source drift'
    Reject 'candidate changed during validation' {Test-ProtocolEvidence} '候选已改变'
}finally{if(Test-Path -LiteralPath $sentinel){[IO.File]::Delete($sentinel)}}
if((Get-ProtocolSnapshot).id -cne $batch){throw 'fixture cleanup did not restore starting candidate'}
Write-Output 'CHECKER CONTROLS ONLY -- no product capability is authorized by this output'
"""
if __name__=='__main__':
    p=argparse.ArgumentParser();p.add_argument('manual');p.add_argument('repo');p.add_argument('kind',choices=['baseline','controls']);p.add_argument('dest',type=Path);a=p.parse_args()
    with a.dest.open('x',encoding='utf-8') as f:f.write(make(a.manual,a.repo,a.kind))
