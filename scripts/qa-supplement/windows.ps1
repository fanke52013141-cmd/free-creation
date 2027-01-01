# Dedicated hosted Windows runner only. Never run on a user's PC or self-hosted runner.
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $false
if (-not $IsWindows -or $env:GITHUB_ACTIONS -cne 'true' -or $env:RUNNER_ENVIRONMENT -cne 'github-hosted' -or
    $env:GITHUB_REF -cnotmatch '^refs/heads/qa/business-(?:probes|running)-[A-Za-z0-9._-]+$' -or
    $env:GITHUB_SHA -cnotmatch '^[a-f0-9]{40}$') { throw 'NOT_DEDICATED_HOSTED_QA_BRANCH' }
$qa = Join-Path $env:GITHUB_WORKSPACE 'suite'
$product = Join-Path $env:GITHUB_WORKSPACE 'product'
$kind = $env:FC_QA_KIND
$probeKinds = @('e2-GUI','e2-CLI','e2-MCP','e3-all','v07-gui','v07-cli','v07-mcp')
$runningKinds = @('v07-running-gui','v07-running-cli','v07-running-mcp')
if (($env:GITHUB_REF -cmatch '^refs/heads/qa/business-probes-' -and $kind -notin $probeKinds) -or
    ($env:GITHUB_REF -cmatch '^refs/heads/qa/business-running-' -and $kind -notin $runningKinds)) { throw 'UNKNOWN_KIND_FOR_QA_BRANCH' }
Set-Location -LiteralPath $qa
$head = (git rev-parse HEAD).Trim()
if ($LASTEXITCODE -ne 0 -or $head -cne $env:GITHUB_SHA -or (git status --porcelain -uall)) { throw 'CANDIDATE_NOT_CLEAN_EXACT_SHA' }

$cfg = Get-Content -Raw (Join-Path $qa 'scripts/qa-supplement/product.json') | ConvertFrom-Json
Set-Location -LiteralPath $product
if ((git rev-parse HEAD).Trim() -cne $cfg.source -or (git rev-parse 'HEAD^{tree}').Trim() -cne $cfg.tree -or (git status --porcelain -uall) -or (Get-FileHash -Algorithm SHA256 pnpm-lock.yaml).Hash.ToLowerInvariant() -cne $cfg.lock_sha256) {throw 'PRODUCT_BINDING_MISMATCH'}
$public = Join-Path $env:RUNNER_TEMP 'business-probe-projection'
if (Test-Path -LiteralPath $public) { throw 'STALE_EVIDENCE_ROOT' }
New-Item -ItemType Directory -Path $public | Out-Null
$isolated = Join-Path $env:RUNNER_TEMP ('foundation-v2-isolation-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $isolated | Out-Null
$group = 'CanvasFoundationV2-' + [guid]::NewGuid().ToString('N')
$exit = 1
$record = [ordered]@{ sha=$cfg.source; qaSha=$head; status='blocked'; fixtureOnly=$true; humanApproval='not-performed'; installedPackage=$false; sandbox='hosted-windows-firewall'; reason='isolation-not-established'; programs=@() }
try {
  # Resolve binaries before replacing the inherited profile directories.
  $node = (Get-Command node.exe -ErrorAction Stop).Source
  $node24 = (Resolve-Path -LiteralPath $env:CANVAS_V2_NODE24_PATH -ErrorAction Stop).Path
  $node22Version = (& $node --version).Trim()
  if ($LASTEXITCODE -ne 0 -or $node22Version -notmatch '^v22\.') { throw 'NODE22_NOT_AVAILABLE' }
  $node24Version = (& $node24 --version).Trim()
  if ($LASTEXITCODE -ne 0 -or $node24Version -notmatch '^v24\.' -or $node24 -ieq $node) { throw 'NODE24_NOT_AVAILABLE' }
  $electron = (& $node -p "require('fs').realpathSync(require('electron'))").Trim()
  if ($LASTEXITCODE -ne 0 -or -not (Test-Path -LiteralPath $electron -PathType Leaf)) { throw 'ELECTRON_NOT_INSTALLED' }
  $playwrightBrowser = (& $node -p "require('playwright').chromium.executablePath()").Trim()
  if ($LASTEXITCODE -ne 0 -or -not (Test-Path -LiteralPath $playwrightBrowser -PathType Leaf)) { throw 'CHROMIUM_NOT_INSTALLED' }
  $pwBrowserRoot = (Get-Item -LiteralPath $playwrightBrowser).Directory.Parent.Parent.FullName
  # Include headless shell and system browser channels. FFmpeg and the shell/CLI
  # executables used by fixtures cannot exchange data off-host during tests.
  $programs = @($node,$node24,$electron,$playwrightBrowser)
  foreach ($name in @('pwsh.exe','powershell.exe','curl.exe','git.exe','ffmpeg.exe','ffprobe.exe')) {
    $command = Get-Command $name -ErrorAction Stop
    $programs += $command.Source
  }
  $programs += @(Get-ChildItem -LiteralPath $pwBrowserRoot -Recurse -File -Filter '*.exe' | ForEach-Object FullName)
  foreach ($dir in @("$env:ProgramFiles\Google\Chrome\Application", "${env:ProgramFiles(x86)}\Google\Chrome\Application",
                          "$env:ProgramFiles\Microsoft\Edge\Application", "${env:ProgramFiles(x86)}\Microsoft\Edge\Application")) {
    if (Test-Path -LiteralPath $dir -PathType Container) {
      $programs += @(Get-ChildItem -LiteralPath $dir -File -Filter '*.exe' | ForEach-Object FullName)
    }
  }
  $programs = @($programs | Sort-Object -Unique)
  # Use active policy, not merely configured-but-disabled firewall rules. IPv4
  # excludes the entire loopback block; IPv6 excludes ::1. No external probe.
  if (@(Get-NetFirewallProfile -PolicyStore ActiveStore | Where-Object { $_.Enabled -ne 'True' }).Count) {
    throw 'FIREWALL_NOT_ACTIVE'
  }
  $remote = @('0.0.0.0-126.255.255.255','128.0.0.0-255.255.255.255','::2-ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff')
  foreach ($program in $programs) {
    if (-not (Test-Path -LiteralPath $program -PathType Leaf)) { throw 'RULE_PROGRAM_MISSING' }
    New-NetFirewallRule -Name ($group+'-'+[guid]::NewGuid().ToString('N')) -DisplayName $group -Group $group `
      -Direction Outbound -Action Block -Enabled True -Profile Any -Program $program -RemoteAddress $remote | Out-Null
  }
  $rules = @(Get-NetFirewallRule -PolicyStore ActiveStore -Group $group)
  if ($rules.Count -ne $programs.Count -or @($rules | Where-Object { $_.Enabled -ne 'True' -or $_.Direction -ne 'Outbound' -or $_.Action -ne 'Block' }).Count) {
    throw 'FIREWALL_RULES_NOT_ACTIVE'
  }

  # Do not pass ambient secrets, provider variables, user profile paths, proxy
  # settings or workflow tokens to the suite. Preserve only the toolchain,
  # public run identity and Windows system location. Parent env restored below.
  $keep = @('Path','SystemRoot','SystemDrive','windir','ComSpec','PATHEXT','OS','PROCESSOR_ARCHITECTURE','PROCESSOR_IDENTIFIER',
            'NUMBER_OF_PROCESSORS','ProgramFiles','ProgramFiles(x86)','ProgramW6432','ProgramData','CommonProgramFiles','CommonProgramFiles(x86)',
            'GITHUB_ACTIONS','GITHUB_REF','GITHUB_SHA','GITHUB_RUN_ID','GITHUB_RUN_ATTEMPT','GITHUB_WORKSPACE','RUNNER_ENVIRONMENT')
  $before = @{}
  Get-ChildItem Env: | ForEach-Object { $before[$_.Name] = $_.Value }
  try {
    foreach ($name in @($before.Keys)) {
      if ($name -notin $keep) { [Environment]::SetEnvironmentVariable($name,$null,'Process') }
    }
    foreach ($name in @('HOME','USERPROFILE')) { [Environment]::SetEnvironmentVariable($name,$isolated,'Process') }
    $env:HOMEDRIVE = [IO.Path]::GetPathRoot($isolated).TrimEnd('\')
    $env:HOMEPATH = $isolated.Substring(2)
    $env:APPDATA = Join-Path $isolated 'AppData\Roaming'
    $env:LOCALAPPDATA = Join-Path $isolated 'AppData\Local'
    $env:TEMP = $env:TMP = Join-Path $isolated 'temp'
    $env:CANVAS_DATA_DIR = Join-Path $isolated 'data'
    $env:PLAYWRIGHT_BROWSERS_PATH = $pwBrowserRoot
    $env:CI = 'true'
    $env:NO_COLOR = '1'
    foreach ($dir in @($env:APPDATA,$env:LOCALAPPDATA,$env:TEMP,$env:CANVAS_DATA_DIR)) {
      New-Item -ItemType Directory -Path $dir -Force | Out-Null
    }
    $record.node22Version=$node22Version
    $record.node24Version=$node24Version
    $record.node24Sha256=(Get-FileHash -Algorithm SHA256 -LiteralPath $node24).Hash.ToLowerInvariant()
    $env:CANVAS_V2_NODE24_PATH=$node24
    $record.status='active'; $record.reason=''; $record.programs=@($programs | ForEach-Object { [IO.Path]::GetFileName($_) })
    $record | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath (Join-Path $public 'isolation.json') -Encoding utf8
    $env:CANVAS_V2_ISOLATED_RUNNING = '1'
    # Same SHA for all receipts. Exit code stays nonzero on any blocked gate.
    $env:CANVAS_OWNER='1'
    & $node (Join-Path $qa 'scripts/qa-supplement/run.cjs') $product $public $isolated $kind
    $exit = $LASTEXITCODE
  } finally {
    foreach ($entry in @(Get-ChildItem Env:)) { [Environment]::SetEnvironmentVariable($entry.Name,$null,'Process') }
    foreach ($name in $before.Keys) { [Environment]::SetEnvironmentVariable($name,$before[$name],'Process') }
  }
} catch {
  # Never forward ambient environment or raw app/PowerShell exception values.
  $record.status='blocked'; $record.reason='ISOLATION_OR_RUNNER_FAILED'
  $record | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath (Join-Path $public 'isolation.json') -Encoding utf8
  Write-Error 'Foundation V2 isolation or invocation failed. Native verification cannot be credited.' -ErrorAction Continue
} finally {
  Get-NetFirewallRule -Group $group -ErrorAction SilentlyContinue | Remove-NetFirewallRule -ErrorAction Stop
}
exit $exit
