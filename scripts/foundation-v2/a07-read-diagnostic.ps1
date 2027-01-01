# Dedicated hosted runner. No user profiles, credentials, remote services or installers.
$ErrorActionPreference='Stop'
$PSNativeCommandUseErrorActionPreference=$false
if (-not $IsWindows -or $env:GITHUB_ACTIONS -cne 'true' -or $env:RUNNER_ENVIRONMENT -cne 'github-hosted' -or
    $env:GITHUB_REF -cnotmatch '^refs/heads/qa/a07-read-diagnostic-[A-Za-z0-9._-]+$' -or
    $env:GITHUB_SHA -cnotmatch '^[a-f0-9]{40}$') { throw 'NOT_HOSTED_QA' }
Set-Location -LiteralPath $env:GITHUB_WORKSPACE
$head=(git rev-parse HEAD).Trim()
$base=(git rev-parse 'HEAD^').Trim()
$tree=(git rev-parse 'HEAD^{tree}').Trim()
if ($head -cne $env:GITHUB_SHA -or $base -cne 'efbbafde44e855602e1a8f466b1b25739586fce4' -or
    (git status --porcelain -uall)) { throw 'NOT_CLEAN_EXACT_CANDIDATE' }
$allow=@('.github/workflows/a07-read-diagnostic.yml','scripts/foundation-v2/a07-read-diagnostic.cjs',
  'scripts/foundation-v2/a07-read-diagnostic.ps1','test/project-state-repair.test.ts')
$actual=@(git diff --name-only 'HEAD^' HEAD)
if ($LASTEXITCODE -ne 0 -or $actual.Count -ne $allow.Count -or @(Compare-Object $allow $actual).Count) {
  throw 'NOT_DIAGNOSTIC_ONLY_DIFF'
}
$public=Join-Path $env:RUNNER_TEMP 'a07-read-diagnostic-public'
$isolated=Join-Path $env:RUNNER_TEMP ('a07-read-diagnostic-'+[guid]::NewGuid().ToString('N'))
if (Test-Path -LiteralPath $public) { throw 'STALE_RECEIPT' }
New-Item -ItemType Directory -Path $public,$isolated | Out-Null
$group='CanvasA07-'+[guid]::NewGuid().ToString('N')
$exit=1
$meta=[ordered]@{head=$head;tree=$tree;base=$base;fixtureOnly=$true;isolated=$false;status='blocked'}
try {
  $node=(Get-Command node.exe -ErrorAction Stop).Source
  $electron=(& $node -p "require('fs').realpathSync(require('electron'))").Trim()
  if ($LASTEXITCODE -ne 0 -or -not (Test-Path -LiteralPath $electron -PathType Leaf)) { throw 'ELECTRON_MISSING' }
  $nodeVersion=(& $node --version).Trim()
  if ($nodeVersion -cnotmatch '^v22\.[0-9]+\.[0-9]+$') { throw 'NODE22_REQUIRED' }
  # No test launches providers/child commands; Electron and Node are blocked
  # from non-loopback traffic. Use active-store enforcement like Foundation.
  if (@(Get-NetFirewallProfile -PolicyStore ActiveStore | Where-Object { $_.Enabled -ne 'True' }).Count) { throw 'FIREWALL_DISABLED' }
  $remote=@('0.0.0.0-126.255.255.255','128.0.0.0-255.255.255.255','::2-ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff')
  foreach($program in @($node,$electron)) {
    New-NetFirewallRule -Name ($group+'-'+[guid]::NewGuid().ToString('N')) -DisplayName $group -Group $group `
      -Direction Outbound -Action Block -Enabled True -Profile Any -Program $program -RemoteAddress $remote | Out-Null
  }
  $rules=@(Get-NetFirewallRule -PolicyStore ActiveStore -Group $group)
  if ($rules.Count -ne 2 -or @($rules | Where-Object { $_.Enabled -ne 'True' -or $_.Direction -ne 'Outbound' -or $_.Action -ne 'Block' }).Count) { throw 'FIREWALL_NOT_ACTIVE' }
  $keep=@('Path','SystemRoot','SystemDrive','windir','ComSpec','PATHEXT','OS','PROCESSOR_ARCHITECTURE','PROCESSOR_IDENTIFIER',
    'NUMBER_OF_PROCESSORS','ProgramFiles','ProgramFiles(x86)','ProgramW6432','ProgramData','CommonProgramFiles','CommonProgramFiles(x86)')
  $before=@{}
  Get-ChildItem Env: | ForEach-Object {$before[$_.Name]=$_.Value}
  try {
    foreach($name in @($before.Keys)) {if($name -notin $keep) {[Environment]::SetEnvironmentVariable($name,$null,'Process')}}
    $env:HOME=$env:USERPROFILE=$isolated
    $env:HOMEDRIVE=[IO.Path]::GetPathRoot($isolated).TrimEnd('\')
    $env:HOMEPATH=$isolated.Substring(2)
    $env:APPDATA=Join-Path $isolated 'AppData\Roaming'
    $env:LOCALAPPDATA=Join-Path $isolated 'AppData\Local'
    $env:TEMP=$env:TMP=Join-Path $isolated 'temp'
    $env:CANVAS_DATA_DIR=Join-Path $isolated 'data'
    foreach($dir in @($env:APPDATA,$env:LOCALAPPDATA,$env:TEMP,$env:CANVAS_DATA_DIR)) {New-Item -ItemType Directory -Path $dir -Force | Out-Null}
    $env:CI='true'
    $env:NO_COLOR='1'
    $meta.isolated=$true
    $meta.status='active'
    $meta.node=$nodeVersion
    $meta | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath (Join-Path $public 'isolation.json') -Encoding utf8
    & $node scripts/foundation-v2/a07-read-diagnostic.cjs $public $isolated $head $tree
    $exit=$LASTEXITCODE
  } finally {
    foreach($entry in @(Get-ChildItem Env:)) {[Environment]::SetEnvironmentVariable($entry.Name,$null,'Process')}
    foreach($name in $before.Keys) {[Environment]::SetEnvironmentVariable($name,$before[$name],'Process')}
  }
} catch {
  $meta.status='blocked'
  $meta | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath (Join-Path $public 'isolation.json') -Encoding utf8
  Write-Error 'A07_ISOLATION_OR_INVOCATION_FAILED' -ErrorAction Continue
} finally {
  Get-NetFirewallRule -Group $group -ErrorAction SilentlyContinue | Remove-NetFirewallRule -ErrorAction Stop
}
exit $exit
