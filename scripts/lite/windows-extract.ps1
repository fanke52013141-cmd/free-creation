param(
    [Parameter(Mandatory=$true)][ValidateSet('PowerShell','Explorer')][string]$Mode,
    [Parameter(Mandatory=$true)][string]$ZipPath,
    [Parameter(Mandatory=$true)][string]$Destination,
    [Parameter(Mandatory=$true)][int]$ExpectedFiles,
    [Parameter(Mandatory=$true)][long]$ExpectedBytes
)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
Set-StrictMode -Version Latest
if ($PSVersionTable.PSEdition -ne 'Desktop' -or $PSVersionTable.PSVersion.Major -ne 5 -or $PSVersionTable.PSVersion.Minor -lt 1) {
    throw 'Consumer extraction requires the Windows PowerShell 5.1 inbox engine'
}
# A child of Node launched by PowerShell 7 can inherit Core-only module paths.
# Pin this process to its own inbox modules before any module auto-loading.
$systemModules = Join-Path $PSHOME 'Modules'
$env:PSModulePath = $systemModules
Write-Output ('Native extractor engine: ' + $PSVersionTable.PSVersion + ' ' + $PSVersionTable.PSEdition + '; CLR ' + [Environment]::Version)
if (-not (Test-Path -LiteralPath $ZipPath -PathType Leaf)) { throw 'Consumer ZIP is missing' }
if (-not (Test-Path -LiteralPath $Destination -PathType Container)) { throw 'Consumer destination is missing' }
if (@(Get-ChildItem -LiteralPath $Destination -Force).Count -ne 0) { throw 'Consumer destination is not fresh' }
if ($ExpectedFiles -le 0 -or $ExpectedBytes -le 0) { throw 'Invalid source archive expectations' }
if ($Mode -eq 'PowerShell') {
    # Windows PowerShell's own module, not a newer PowerShell 7/PSGallery copy.
    $archiveHome = Join-Path $systemModules 'Microsoft.PowerShell.Archive'
    $manifest = Join-Path $archiveHome 'Microsoft.PowerShell.Archive.psd1'
    if (-not (Test-Path -LiteralPath $manifest -PathType Leaf)) { throw 'Windows inbox Archive module is missing' }
    Import-Module -Name $manifest -Force -ErrorAction Stop
    $command = Get-Command 'Microsoft.PowerShell.Archive\Expand-Archive' -ErrorAction Stop
    if ($null -eq $command.Module -or $command.Module.Name -ne 'Microsoft.PowerShell.Archive' -or
        -not [string]::Equals($command.Module.ModuleBase, $archiveHome, [StringComparison]::OrdinalIgnoreCase)) {
        throw 'Expand-Archive did not resolve to the Windows inbox Archive module'
    }
    Write-Output ('Native Archive module: ' + $command.Module.Version + '; source ' + $command.Module.ModuleBase)
    Microsoft.PowerShell.Archive\Expand-Archive -LiteralPath $ZipPath -DestinationPath $Destination -ErrorAction Stop
    return
}
# Real Windows compressed-folder shell namespace. CopyHere intentionally has
# no completion notification and can ignore some flags. Keep the COM source
# alive, observe count + byte total, then independently verify each SHA in Node.
$shell = New-Object -ComObject Shell.Application
$source = $shell.NameSpace($ZipPath)
$target = $shell.NameSpace($Destination)
if ($null -eq $source -or $null -eq $target) { throw 'Windows Explorer compressed-folder extractor unavailable' }
$target.CopyHere($source.Items(), 1556)
$deadline = [DateTime]::UtcNow.AddMinutes(5)
$completeScans = 0
while ([DateTime]::UtcNow -lt $deadline) {
    $files = @(Get-ChildItem -LiteralPath $Destination -Recurse -File -Force -ErrorAction SilentlyContinue)
    $count = $files.Count
    $bytes = 0L
    foreach ($file in $files) { $bytes += [long]$file.Length }
    if ($count -eq $ExpectedFiles -and $bytes -eq $ExpectedBytes) {
        $completeScans++
        if ($completeScans -ge 2) { return }
    } else {
        $completeScans = 0
    }
    Start-Sleep -Milliseconds 1200
}
throw ('Windows Explorer extraction incomplete before deadline; files ' + $count + '/' + $ExpectedFiles + ', bytes ' + $bytes + '/' + $ExpectedBytes)
