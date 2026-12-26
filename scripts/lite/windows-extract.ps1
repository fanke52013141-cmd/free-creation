param(
    [Parameter(Mandatory=$true)][ValidateSet('PowerShell','Explorer')][string]$Mode,
    [Parameter(Mandatory=$true)][string]$ZipPath,
    [Parameter(Mandatory=$true)][string]$Destination,
    [Parameter(Mandatory=$true)][int]$ExpectedFiles,
    [Parameter(Mandatory=$true)][long]$ExpectedBytes
)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
if (-not (Test-Path -LiteralPath $ZipPath -PathType Leaf)) { throw 'Consumer ZIP is missing' }
if (-not (Test-Path -LiteralPath $Destination -PathType Container)) { throw 'Consumer destination is missing' }
if (@(Get-ChildItem -LiteralPath $Destination -Force).Count -ne 0) { throw 'Consumer destination is not fresh' }
if ($ExpectedFiles -le 0 -or $ExpectedBytes -le 0) { throw 'Invalid source archive expectations' }
if ($Mode -eq 'PowerShell') {
    # Windows PowerShell's inbox archive module (not a third-party extractor).
    Expand-Archive -LiteralPath $ZipPath -DestinationPath $Destination -ErrorAction Stop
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
