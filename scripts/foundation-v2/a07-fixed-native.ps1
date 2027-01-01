# Disposable hosted Windows checkout only. Never run on a user's PC.
$ErrorActionPreference='Stop'
$PSNativeCommandUseErrorActionPreference=$false
$base='f99e6ba821926e53773fbd22d9a824a2a26dd963'
$productTree='14c1b2f2a81b8051c4bbbf116032cc1eb4743318'
if (-not $IsWindows -or $env:GITHUB_ACTIONS -cne 'true' -or $env:RUNNER_ENVIRONMENT -cne 'github-hosted' -or
    $env:GITHUB_REF -cnotmatch '^refs/heads/qa/a07-fixed-native-[A-Za-z0-9._-]+$' -or
    $env:GITHUB_SHA -cnotmatch '^[a-f0-9]{40}$') { throw 'NOT_HOSTED_QA' }
Set-Location -LiteralPath $env:GITHUB_WORKSPACE
$qaHead=(git rev-parse HEAD).Trim()
$qaTree=(git rev-parse 'HEAD^{tree}').Trim()
if ($qaHead -cne $env:GITHUB_SHA -or (git rev-parse 'HEAD^').Trim() -cne $base -or
    (git rev-parse "$base^{tree}").Trim() -cne $productTree -or (git status --porcelain -uall)) { throw 'WRONG_QA_SOURCE' }
$allow=@('.github/workflows/a07-fixed-native.yml','scripts/foundation-v2/a07-fixed-native.cjs',
  'scripts/foundation-v2/a07-fixed-native.ps1')
$actual=@(git diff --name-only 'HEAD^' HEAD)
if ($LASTEXITCODE -ne 0 -or $actual.Count -ne $allow.Count -or @(Compare-Object $allow $actual).Count) { throw 'NOT_QA_ONLY_DIFF' }
$public=Join-Path $env:RUNNER_TEMP 'a07-fixed-native-public'
$isolated=Join-Path $env:RUNNER_TEMP ('a07-fixed-native-'+[guid]::NewGuid().ToString('N'))
if (Test-Path -LiteralPath $public) { throw 'STALE_RECEIPT' }
New-Item -ItemType Directory -Path $public,$isolated | Out-Null
$group='CanvasA07Fixed-'+[guid]::NewGuid().ToString('N')
$exit=1
$meta=[ordered]@{qaHead=$qaHead;qaTree=$qaTree;productHead=$base;productTree=$productTree;fixtureOnly=$true;isolated=$false;status='blocked';restoredQA=$false}
try {
  $node=(Get-Command node.exe -ErrorAction Stop).Source
  $git=(Get-Command git.exe -ErrorAction Stop).Source
  $electron=(& $node -p "require('fs').realpathSync(require('electron'))").Trim()
  if ($LASTEXITCODE -ne 0 -or -not (Test-Path -LiteralPath $electron -PathType Leaf)) { throw 'ELECTRON_MISSING' }
  $nodeVersion=(& $node --version).Trim()
  if ($nodeVersion -cnotmatch '^v22\.[0-9]+\.[0-9]+$') { throw 'NODE22_REQUIRED' }
  if (@(Get-NetFirewallProfile -PolicyStore ActiveStore | Where-Object { $_.Enabled -ne 'True' }).Count) { throw 'FIREWALL_DISABLED' }
  $remote=@('0.0.0.0-126.255.255.255','128.0.0.0-255.255.255.255','::2-ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff')
  foreach($program in @($node,$electron,$git)) {
    New-NetFirewallRule -Name ($group+'-'+[guid]::NewGuid().ToString('N')) -DisplayName $group -Group $group `
      -Direction Outbound -Action Block -Enabled True -Profile Any -Program $program -RemoteAddress $remote | Out-Null
  }
  $rules=@(Get-NetFirewallRule -PolicyStore ActiveStore -Group $group)
  if ($rules.Count -ne 3 -or @($rules | Where-Object { $_.Enabled -ne 'True' -or $_.Direction -ne 'Outbound' -or $_.Action -ne 'Block' }).Count) { throw 'FIREWALL_NOT_ACTIVE' }
  # Keep the reviewed runner outside versioned sources; run tests with HEAD
  # actually detached to the original product commit, not the QA tree.
  $runner=Join-Path $isolated 'runner.cjs'
  $runnerSha=(Get-FileHash -Algorithm SHA256 -LiteralPath 'scripts/foundation-v2/a07-fixed-native.cjs').Hash.ToLowerInvariant()
  Copy-Item -LiteralPath 'scripts/foundation-v2/a07-fixed-native.cjs' -Destination $runner
  if ((Get-FileHash -Algorithm SHA256 -LiteralPath $runner).Hash.ToLowerInvariant() -cne $runnerSha) { throw 'RUNNER_COPY_CHANGED' }
  $meta.runnerSha256=$runnerSha
  & $git -c core.autocrlf=false checkout --quiet --detach $base
  if ($LASTEXITCODE -ne 0 -or (git rev-parse HEAD).Trim() -cne $base -or
      (git rev-parse 'HEAD^{tree}').Trim() -cne $productTree -or (git status --porcelain -uall)) { throw 'PRODUCT_NOT_EXACT' }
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
    & $node $runner $public $isolated $qaHead $qaTree $base $productTree
    $exit=$LASTEXITCODE
  } finally {
    foreach($entry in @(Get-ChildItem Env:)) {[Environment]::SetEnvironmentVariable($entry.Name,$null,'Process')}
    foreach($name in $before.Keys) {[Environment]::SetEnvironmentVariable($name,$before[$name],'Process')}
  }
  if ((git rev-parse HEAD).Trim() -cne $base -or (git rev-parse 'HEAD^{tree}').Trim() -cne $productTree -or (git status --porcelain -uall)) { throw 'PRODUCT_WORKTREE_CHANGED' }
  $meta.focusExitCode=$exit
  $meta.status=if ($exit -eq 0) { 'verified' } else { 'failed' }
} catch {
  $meta.status='blocked'
  $exit=1
  Write-Error 'A07_FIXED_ISOLATION_OR_INVOCATION_FAILED' -ErrorAction Continue
} finally {
  # No forced reset, no erasing unknown changes: if restoration is unsafe it
  # fails closed on this disposable runner and remains explicitly unverified.
  try {
    if (git status --porcelain -uall) { throw 'WORKTREE_DIRTY' }
    & git -c core.autocrlf=false checkout --quiet --detach $qaHead
    if ($LASTEXITCODE -ne 0 -or (git rev-parse HEAD).Trim() -cne $qaHead -or
        (git rev-parse 'HEAD^{tree}').Trim() -cne $qaTree -or (git status --porcelain -uall)) { throw 'QA_NOT_RESTORED' }
    $meta.restoredQA=$true
  } catch { $meta.restoredQA=$false; $exit=1 }
  $meta | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath (Join-Path $public 'isolation.json') -Encoding utf8
  Get-NetFirewallRule -Group $group -ErrorAction SilentlyContinue | Remove-NetFirewallRule -ErrorAction Stop
}
exit $exit
