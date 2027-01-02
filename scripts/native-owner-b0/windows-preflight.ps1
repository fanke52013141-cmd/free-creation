# Only a dedicated hosted Windows QA job; no user PC, no product changes, no release.
$ErrorActionPreference='Stop'
$PSNativeCommandUseErrorActionPreference=$false
if (-not $IsWindows -or $env:GITHUB_ACTIONS -cne 'true' -or $env:RUNNER_ENVIRONMENT -cne 'github-hosted' -or
    $env:GITHUB_REF -cnotmatch '^refs/heads/qa/native-owner-b0-[A-Za-z0-9._-]+$' -or $env:GITHUB_SHA -cnotmatch '^[a-f0-9]{40}$'){throw 'HOSTED_QA_ONLY'}
$control=Join-Path $env:GITHUB_WORKSPACE 'control'
$base=Join-Path $env:GITHUB_WORKSPACE 'baseline'
$candidate=Join-Path $env:GITHUB_WORKSPACE 'candidate'
$kit=Join-Path $control 'scripts/native-owner-b0'
$lockFile=Join-Path $kit 'source-lock.json'
$public=Join-Path $env:RUNNER_TEMP 'native-owner-b0-receipts'
if(Test-Path -LiteralPath $public){throw 'STALE_RECEIPTS'}
New-Item -ItemType Directory $public|Out-Null
$isolated=Join-Path $env:RUNNER_TEMP ('native-owner-b0-'+[guid]::NewGuid().ToString('N'))
$raw=Join-Path $isolated 'private'
New-Item -ItemType Directory $raw -Force | Out-Null
$group='CanvasNativeOwnerB0-'+[guid]::NewGuid().ToString('N')
$m=[ordered]@{isolation='blocked';reason='PREREQUISITE';formalAcceptance=$false;edition='official-personal-source-QA';source=@{};nativeExit=@{A='not-run';B='not-run'};programFirewallVerified=$false;samePinnedTools=$false;interactiveSession=$false;fixtureOnly=$true;humanApproval='not-performed';paidModelCalls=0}
$exit=1;$createdDriver=$false;$drv=$null;$ct=$null
function Save-Manifest{$m|ConvertTo-Json -Depth 12|Set-Content -LiteralPath (Join-Path $public 'manifest.json') -Encoding utf8NoBOM}
function ShaFile($p){(Get-FileHash -LiteralPath $p -Algorithm SHA256).Hash.ToLowerInvariant()}
function Confirm-Source($root,$sha,$tree){
 Push-Location -LiteralPath $root
 try{
  $s=(& git rev-parse HEAD).Trim();if($LASTEXITCODE -ne 0 -or $s -cne $sha){throw 'CHECKOUT_SHA_MISMATCH'}
  $t=(& git rev-parse 'HEAD^{tree}').Trim();if($LASTEXITCODE -ne 0 -or ($tree -and $t -cne $tree)){throw 'CHECKOUT_TREE_MISMATCH'}
  $dirty=& git status --porcelain -uall;if($LASTEXITCODE -ne 0 -or $dirty){throw 'CHECKOUT_DIRTY'}
  return $t
 }finally{Pop-Location}
}
function Get-RuntimePaths($root,$node){
 Push-Location -LiteralPath $root
 try{
  $e=(& $node -p "require('fs').realpathSync(require('electron'))").Trim()
  if($LASTEXITCODE -ne 0 -or -not(Test-Path -LiteralPath $e -PathType Leaf)){throw 'NO_ELECTRON'}
  $p=(& $node -p "require('playwright').chromium.executablePath()").Trim()
  if($LASTEXITCODE -ne 0 -or -not(Test-Path -LiteralPath $p -PathType Leaf)){throw 'NO_CHROMIUM'}
  @{electron=$e;chromium=$p;browserRoot=(Get-Item -LiteralPath $p).Directory.Parent.Parent.FullName}
 }finally{Pop-Location}
}
try{
 $lock=Get-Content -LiteralPath $lockFile -Raw|ConvertFrom-Json
 if($lock.A.sha -cne '8d0f539a5478c0d6162dbbdda1541f1dd8aa84f0' -or $lock.A.tree -cne '14210c10eaae8a8e0192e6893d3709c40d05be30' -or
    $lock.B.sha -cne 'a0963e2826850c3c62f061b1e2585c3a015e6ce2' -or $lock.B.tree -cne '5da5a2bdf9e82f89d14a5ffe8a24757f26f0664f' -or $lock.B.sha -ceq $lock.A.sha -or $lock.B.tree -ceq $lock.A.tree){throw 'SOURCE_LOCK_INCOMPLETE'}
 $ct=Confirm-Source $control $env:GITHUB_SHA $null
 $arms=@(@{name='A';root=$base;source=$lock.A},@{name='B';root=$candidate;source=$lock.B})
 foreach($arm in $arms){$null=Confirm-Source $arm.root $arm.source.sha $arm.source.tree}
 $m.source=@{A=$lock.A;B=$lock.B;control=@{sha=$env:GITHUB_SHA;tree=$ct}}
 $roots=@($control,$base,$candidate)
 foreach($p in @('package.json','pnpm-lock.yaml','scripts/benchmark-canvas-b0.cjs','scripts/compare-canvas-tiers.cjs','scripts/canvas-perf-fixtures.cjs','scripts/qa-output.cjs','scripts/test-canvas-perf-harness.cjs','electron.vite.config.ts','scripts/commercial-build-profile.ts')){
  if(@($roots|ForEach-Object{ShaFile (Join-Path $_ $p)}|Sort-Object -Unique).Count -ne 1){throw 'SOURCE_TOOL_OR_LOCK_MISMATCH'}
 }
 $node=(Get-Command node.exe -ErrorAction Stop).Source
 $node24=(Resolve-Path -LiteralPath $env:CANVAS_V2_NODE24_PATH).Path
 $v22=(& $node --version).Trim();if($LASTEXITCODE -ne 0 -or $v22 -notmatch '^v22\.'){throw 'NODE22_REQUIRED'}
 $v24=(& $node24 --version).Trim();if($LASTEXITCODE -ne 0 -or $v24 -notmatch '^v24\.' -or $node24 -ieq $node){throw 'NODE24_REQUIRED'}
 $paths=@($roots|ForEach-Object{Get-RuntimePaths $_ $node})
 foreach($key in @('electron','chromium')){if(@($paths|ForEach-Object{ShaFile $_[$key]}|Sort-Object -Unique).Count -ne 1){throw 'DIFFERENT_NATIVE_RUNTIME'}}
 if(@($paths|ForEach-Object{$_.browserRoot}|Sort-Object -Unique).Count -ne 1){throw 'DIFFERENT_BROWSER_ROOT'}
 $m.tools=@{electron=ShaFile $paths[0].electron;chromium=ShaFile $paths[0].chromium;node22=ShaFile $node;node24=ShaFile $node24;node22Version=$v22;node24Version=$v24}
 $m.samePinnedTools=$true
 $m.sessionId=(Get-Process -Id $PID).SessionId
 if(-not [Environment]::UserInteractive -or $m.sessionId -le 0){$m.reason='NO_INTERACTIVE_SESSION';throw 'NO_INTERACTIVE_SESSION'}
 $m.interactiveSession=$true
 $m.nativeVideoAdapters=@(Get-CimInstance Win32_VideoController|ForEach-Object{
  if($_.PNPDeviceID -match '^PCI\\VEN_([0-9A-F]{4})&DEV_([0-9A-F]{4})' -and $_.Status -eq 'OK'){
   @{vendorId=[Convert]::ToInt32($Matches[1],16);deviceId=[Convert]::ToInt32($Matches[2],16)}
  }
 })
 if(-not @($m.nativeVideoAdapters|Where-Object{$_.vendorId -in @(0x10DE,0x1002,0x8086)}).Count){$m.reason='NO_OS_HARDWARE_GPU';throw 'NO_OS_HARDWARE_GPU'}
 # Existing hosted-QA loopback-only program isolation expanded to all three roots.
 $programs=@($node,$node24)
 foreach($p in $paths){$programs+=@($p.electron,$p.chromium)}
 foreach($n in @('pwsh.exe','powershell.exe','cmd.exe','curl.exe','git.exe')){$programs+=(Get-Command $n -ErrorAction Stop).Source}
 foreach($n in @('ffmpeg.exe','ffprobe.exe')){$p=Get-Command $n -ErrorAction SilentlyContinue;if($p){$programs+=$p.Source}}
 $programs+=@(Get-ChildItem -LiteralPath $paths[0].browserRoot -Recurse -File -Filter '*.exe'|ForEach-Object FullName)
 foreach($r in $roots){$programs+=@(Get-ChildItem -LiteralPath (Join-Path $r 'node_modules') -Recurse -File -Filter '*.exe'|ForEach-Object FullName)}
 $programFiles32=[Environment]::GetEnvironmentVariable('ProgramFiles(x86)')
 foreach($dir in @("$env:ProgramFiles\Google\Chrome\Application","$env:ProgramFiles\Microsoft\Edge\Application","$programFiles32\Microsoft\Edge\Application","$programFiles32\Google\Chrome\Application")){
  if(Test-Path -LiteralPath $dir -PathType Container){$programs+=@(Get-ChildItem -LiteralPath $dir -File -Filter '*.exe'|ForEach-Object FullName)}
 }
 $programs=@($programs|Sort-Object -Unique);$expected=@{}
 $remote=@('0.0.0.0-126.255.255.255','128.0.0.0-255.255.255.255','::2-ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff')
 if(@(Get-NetFirewallProfile -PolicyStore ActiveStore|Where-Object{$_.Enabled -ne 'True'}).Count){throw 'FIREWALL_DISABLED'}
 foreach($p in $programs){
  if(-not(Test-Path -LiteralPath $p -PathType Leaf)){throw 'ISOLATION_PROGRAM_MISSING'}
  $name=$group+'-'+[guid]::NewGuid().ToString('N')
  New-NetFirewallRule -Name $name -DisplayName $group -Group $group -Direction Outbound -Action Block -Enabled True -Profile Any -Program $p -RemoteAddress $remote|Out-Null
  $expected[$name]=$p
 }
 function Confirm-Isolation{
  if(@(Get-NetFirewallProfile -PolicyStore ActiveStore|Where-Object{$_.Enabled -ne 'True'}).Count){throw 'FIREWALL_DISABLED'}
  $rules=@(Get-NetFirewallRule -PolicyStore ActiveStore -Group $group)
  if($rules.Count -ne $expected.Count){throw 'ISOLATION_COUNT_MISMATCH'}
  foreach($r in $rules){
   if($r.Enabled -ne 'True' -or $r.Direction -ne 'Outbound' -or $r.Action -ne 'Block' -or $r.Profile -ne 'Any' -or -not $expected.ContainsKey($r.Name)){throw 'ISOLATION_RULE_MISMATCH'}
   $app=@($r|Get-NetFirewallApplicationFilter);$addr=@($r|Get-NetFirewallAddressFilter)
   if($app.Count -ne 1 -or $app[0].Program -ine $expected[$r.Name] -or $addr.Count -ne 1 -or
      @($addr[0].LocalAddress).Count -ne 1 -or [string](@($addr[0].LocalAddress)[0]) -ine 'Any' -or
      (Compare-Object -ReferenceObject @($remote|Sort-Object) -DifferenceObject @($addr[0].RemoteAddress|Sort-Object))){throw 'ISOLATION_FILTER_MISMATCH'}
  }
 }
 Confirm-Isolation
 $m.isolation='active';$m.programFirewallVerified=$true;$m.programCount=$programs.Count;$m.reason='ISOLATED'
 $keep=@('Path','SystemRoot','SystemDrive','windir','ComSpec','PATHEXT','OS','PROCESSOR_ARCHITECTURE','PROCESSOR_IDENTIFIER','NUMBER_OF_PROCESSORS','ProgramFiles','ProgramFiles(x86)','ProgramW6432','ProgramData','CommonProgramFiles','CommonProgramFiles(x86)','GITHUB_ACTIONS','GITHUB_REF','GITHUB_SHA','GITHUB_RUN_ID','GITHUB_RUN_ATTEMPT','GITHUB_WORKSPACE','RUNNER_ENVIRONMENT')
 $before=@{};Get-ChildItem Env:|ForEach-Object{$before[$_.Name]=$_.Value}
 try{
  foreach($k in @($before.Keys)){if($k -notin $keep){[Environment]::SetEnvironmentVariable($k,$null,'Process')}}
  $env:HOME=$env:USERPROFILE=$isolated;$env:HOMEDRIVE=[IO.Path]::GetPathRoot($isolated).TrimEnd('\');$env:HOMEPATH=$isolated.Substring(2)
  $env:APPDATA=Join-Path $isolated 'roaming';$env:LOCALAPPDATA=Join-Path $isolated 'local';$env:TEMP=$env:TMP=Join-Path $isolated 'temp'
  foreach($d in @($env:APPDATA,$env:LOCALAPPDATA,$env:TEMP)){New-Item -ItemType Directory $d|Out-Null}
  $env:PLAYWRIGHT_BROWSERS_PATH=$paths[0].browserRoot;$env:CI='true';$env:NO_COLOR='1';$env:CANVAS_V2_NODE24_PATH=$node24;$env:CANVAS_V2_ISOLATED_RUNNING='1'
  $drv=Join-Path $control 'scripts/benchmark-canvas-owner-b0.qa.cjs'
  $m.reason='QA_HARNESS'
  Push-Location -LiteralPath $control
  try{
   & $node --test scripts/test-canvas-perf-harness.cjs 2>&1|Out-File (Join-Path $raw 'harness.log');if($LASTEXITCODE -ne 0){throw 'HARNESS_TEST_FAILED'}
   & $node (Join-Path $kit 'test-driver-initialization.cjs') (Join-Path $control 'scripts/benchmark-canvas-b0.cjs') 2>&1|Out-File (Join-Path $raw 'init-controls.log');if($LASTEXITCODE -ne 0){throw 'INIT_CONTROL_FAILED'}
   & $node (Join-Path $kit 'test-owner-preflight.cjs') (Join-Path $control 'scripts/compare-canvas-tiers.cjs') 2>&1|Out-File (Join-Path $raw 'assess-controls.log');if($LASTEXITCODE -ne 0){throw 'ASSESS_CONTROL_FAILED'}
   $m.offlineControls='passed'
   & $node (Join-Path $kit 'prepare-owner-b0-preflight.cjs') (Join-Path $control 'scripts/benchmark-canvas-b0.cjs') $drv 2>&1|Out-File (Join-Path $raw 'driver.log');if($LASTEXITCODE -ne 0){throw 'DRIVER_FAILED'}
   $createdDriver=$true
  }finally{Pop-Location}
  $m.driverHash=ShaFile $drv
  foreach($arm in $arms){
   Confirm-Isolation;$m.reason='BUILD_'+$arm.name
   Push-Location -LiteralPath $arm.root
   try{
    # Existing official internal source QA build profile, like original six native stages.
    $env:CANVAS_OWNER='1'
    & pnpm build:qa 2>&1|Out-File (Join-Path $raw ($arm.name+'-build.log'));if($LASTEXITCODE -ne 0){throw 'QA_BUILD_FAILED'}
   }finally{Remove-Item Env:CANVAS_OWNER -ErrorAction SilentlyContinue;Pop-Location}
   $null=Confirm-Source $arm.root $arm.source.sha $arm.source.tree
  }
  foreach($arm in $arms){
   Confirm-Isolation;$m.reason='ROW_'+$arm.name
   $report=Join-Path $raw ($arm.name+'.json')
   & $node $drv --app-root $arm.root --build qa --scenarios sparse --sizes 1000 --repeat 1 --frames 600 --hz 60 --seed 571926 --expect-commit $arm.source.sha --run-label ('owner-qa-pre-'+$arm.name) --out $report 2>&1|Out-File (Join-Path $raw ($arm.name+'.log'))
   $m.nativeExit[$arm.name]=$LASTEXITCODE
   $null=Confirm-Source $arm.root $arm.source.sha $arm.source.tree
   if($m.nativeExit[$arm.name] -ne 0){throw 'NATIVE_ROW_FAILED'}
   $r=Get-Content -LiteralPath $report -Raw|ConvertFrom-Json
   if($r.results.Count -ne 1 -or $r.results[0].status -ne 'passed' -or $r.results[0].gpuClass -ne 'hardware-reported-not-physical-panel-proof' -or
      -not $r.results[0].actions.drag.acceptedForComparison -or -not $r.results[0].actions.pan.acceptedForComparison -or -not $r.results[0].actions.zoom.acceptedForComparison){throw 'NATIVE_ROW_INELIGIBLE'}
  }
  $m.reason='ASSESS_PAIR';Save-Manifest
  & $node (Join-Path $kit 'assess-owner-preflight.cjs') $lockFile (Join-Path $public 'manifest.json') (Join-Path $raw 'A.json') (Join-Path $raw 'B.json') (Join-Path $control 'scripts/compare-canvas-tiers.cjs') (Join-Path $public 'eligibility.json')
  $exit=$LASTEXITCODE
  if($exit -eq 0){$m.reason='ELIGIBLE_FOR_FORMAL_REPEATS_ONLY'}
 }finally{
  foreach($e in @(Get-ChildItem Env:)){[Environment]::SetEnvironmentVariable($e.Name,$null,'Process')}
  foreach($k in $before.Keys){[Environment]::SetEnvironmentVariable($k,$before[$k],'Process')}
 }
}catch{
 $m.blocked=$true;$exit=1
 $code=$_.Exception.Message
 $known=@('SOURCE_LOCK_INCOMPLETE','CHECKOUT_SHA_MISMATCH','CHECKOUT_TREE_MISMATCH','CHECKOUT_DIRTY','SOURCE_TOOL_OR_LOCK_MISMATCH','NO_ELECTRON','NO_CHROMIUM','NODE22_REQUIRED','NODE24_REQUIRED','DIFFERENT_NATIVE_RUNTIME','DIFFERENT_BROWSER_ROOT','NO_INTERACTIVE_SESSION','NO_OS_HARDWARE_GPU','FIREWALL_DISABLED','ISOLATION_PROGRAM_MISSING','ISOLATION_COUNT_MISMATCH','ISOLATION_RULE_MISMATCH','ISOLATION_FILTER_MISMATCH','HARNESS_TEST_FAILED','INIT_CONTROL_FAILED','ASSESS_CONTROL_FAILED','DRIVER_FAILED','QA_BUILD_FAILED','NATIVE_ROW_FAILED','NATIVE_ROW_INELIGIBLE')
 $m.blockedCode=if($code -cin $known){$code}else{'PRECONDITION_OR_RUNNER_UNVERIFIED'}
}
finally{
 try{
  if($createdDriver){Remove-Item -LiteralPath $drv -Force -ErrorAction Stop}
  if($ct){$null=Confirm-Source $control $env:GITHUB_SHA $ct}
  if($m.source.A){$null=Confirm-Source $base $m.source.A.sha $m.source.A.tree}
  if($m.source.B){$null=Confirm-Source $candidate $m.source.B.sha $m.source.B.tree}
  $m.sourceIntegrityAfter=[bool]($ct -and $m.source.A -and $m.source.B)
 }catch{$m.sourceIntegrityAfter=$false;$m.reason='POST_SOURCE_INTEGRITY_FAILED';$exit=1}

 # Numeric allow-listed evidence; never publish raw logs/paths or exceptions.
 try{
  $receiptNode=(Get-Command node.exe -ErrorAction Stop).Source
  & $receiptNode (Join-Path $kit 'sanitize-preflight-receipt.cjs') $raw $public
  if($LASTEXITCODE -ne 0){$exit=1;$m.reason='RECEIPT_FAILED'}
 }catch{$exit=1;$m.reason='RECEIPT_FAILED'}
 try{
  $rules=@(Get-NetFirewallRule -Group $group -ErrorAction SilentlyContinue)
  if($rules.Count){$rules|Remove-NetFirewallRule -ErrorAction Stop}
  if(@(Get-NetFirewallRule -Group $group -ErrorAction SilentlyContinue).Count){throw 'CLEANUP_RULES_REMAIN'}
  $m.firewallCleanupSucceeded=$true
 }catch{$m.firewallCleanupSucceeded=$false;$m.reason='FIREWALL_CLEANUP_FAILED';$exit=1}
 $m.preflightEligible=($exit -eq 0 -and $m.reason -ceq 'ELIGIBLE_FOR_FORMAL_REPEATS_ONLY' -and $m.sourceIntegrityAfter -and $m.firewallCleanupSucceeded)
 Save-Manifest
 Remove-Item -LiteralPath $isolated -Recurse -Force -ErrorAction SilentlyContinue
}
exit $exit
