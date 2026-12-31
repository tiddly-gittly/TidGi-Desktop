#requires -Version 7.2
<#
.SYNOPSIS
Upgrade a per-user Squirrel installation from a stable GitHub release.
.EXAMPLE
./scripts/upgradeWindows.ps1 -Version 0.22.0 -WorkDirectory I:\Temp
.EXAMPLE
./scripts/upgradeWindows.ps1 -Version 0.22.0 -VerifyRunning
.DESCRIPTION
Run as the desktop user. Quit TidGi first or supply a host-specific RequestQuit
script block. Start TidGi from the Start menu or the desktop host OUTSIDE the
managed terminal job, then use VerifyRunning. Neither mode launches the app.
#>
[CmdletBinding(DefaultParameterSetName='Upgrade')]
param(
    [Parameter(Mandatory)][ValidatePattern('^\d+\.\d+\.\d+$')][string]$Version,
    [Parameter(ParameterSetName='Upgrade',Mandatory)][string]$WorkDirectory,
    [Parameter(ParameterSetName='Upgrade')][scriptblock]$RequestQuit,
    [Parameter(ParameterSetName='Verify',Mandatory)][switch]$VerifyRunning
)
$ErrorActionPreference = 'Stop'
$root = Join-Path $env:LOCALAPPDATA 'tidgi'
$target = Join-Path $root "app-$Version\tidgi.exe"

function Get-InstalledVersion {
    $entry = Get-ItemProperty 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\tidgi'
    if ($entry.InstallLocation.TrimEnd('\') -ne $root) { throw 'Expected a per-user Squirrel installation.' }
    $entry.DisplayVersion
}

function Confirm-Installation {
    if ((Get-InstalledVersion) -ne $Version -or (Get-Item -LiteralPath $target).VersionInfo.ProductVersion -ne $Version) {
        throw "Expected TidGi $Version at $target."
    }
}

function Get-TidGi {
    Get-Process -Name tidgi -ErrorAction SilentlyContinue | Where-Object { $_.Path -like "$root\app-*\tidgi.exe" }
}

if ($VerifyRunning) {
    Confirm-Installation
    $main = Get-CimInstance Win32_Process -Filter "Name='tidgi.exe'" |
        Where-Object { $_.ExecutablePath -eq $target -and $_.CommandLine -notmatch '--(type=|squirrel-)' }
    if (!$main) { throw "TidGi $Version is installed but no main process was found." }
    Write-Output "Running TidGi $Version (PID $($main.ProcessId))"
    return
}

$installed = Get-InstalledVersion
if ($installed -eq $Version) {
    Confirm-Installation
    Write-Output "Already installed: $target"
    return
}
if ([version]$installed -gt [version]$Version) { throw "Newer version already installed: $installed" }
$arch = [Runtime.InteropServices.RuntimeInformation]::OSArchitecture.ToString().ToLowerInvariant()
$name = "Install-TidGi-Windows-$arch.exe"
$repo = 'tiddly-gittly/TidGi-Desktop'
$release = gh release view "v$Version" -R $repo --json isDraft,isPrerelease,assets | ConvertFrom-Json
if ($LASTEXITCODE -or !$release -or $release.isDraft -or $release.isPrerelease) { throw "Expected stable release v$Version." }
$asset = $release.assets | Where-Object name -CEQ $name
if (!$asset -or $asset.digest -notmatch '^sha256:[0-9a-f]{64}$') { throw "Missing release digest for $name." }
$dir = New-Item -ItemType Directory -Path (Join-Path $WorkDirectory "tidgi-$Version-$([guid]::NewGuid())")
$installer = Join-Path $dir.FullName $name
gh release download "v$Version" -R $repo --pattern $name --dir $dir.FullName
if ($LASTEXITCODE -or "sha256:$((Get-FileHash -LiteralPath $installer).Hash)" -ne $asset.digest) {
    throw "Download or SHA-256 verification failed for $name."
}

if ((Get-TidGi) -and $RequestQuit) {
    & $RequestQuit
    Get-TidGi | Wait-Process -Timeout 45
}
if (Get-TidGi) { throw 'Quit TidGi from the tray before upgrading.' }
$data = Join-Path $env:APPDATA 'TidGi'
$backup = Join-Path $dir.FullName "backup-$installed"
$acl = [Security.AccessControl.DirectorySecurity]::new()
$acl.SetAccessRuleProtection($true, $false)
$acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new(
    [Security.Principal.WindowsIdentity]::GetCurrent().User, 'FullControl', 'ContainerInherit, ObjectInherit', 'None', 'Allow'))
[void][IO.FileSystemAclExtensions]::CreateDirectory($acl, $backup)
Write-Output "Backup: $backup"
$files = @(Get-Item -LiteralPath (Join-Path $data 'settings\settings.json'), (Join-Path $data 'cache-database\meme-loop-cache.db'))
$files += @(Get-ChildItem -LiteralPath (Join-Path $data 'cache-database') -Filter 'meme-loop-cache.db-*' -File)
foreach ($file in $files) {
    Copy-Item -LiteralPath $file.FullName -Destination $backup
    if ((Get-FileHash -LiteralPath $file.FullName).Hash -ne (Get-FileHash -LiteralPath (Join-Path $backup $file.Name)).Hash) {
        throw "Backup failed: $($file.Name)"
    }
}
if ((Get-TidGi) -or (Get-InstalledVersion) -ne $installed) { throw 'Installation changed during backup.' }
$setup = Start-Process -FilePath $installer -ArgumentList '--silent' -PassThru
$setup.WaitForExit()
if ($setup.ExitCode -ne 0) { throw "Setup failed ($($setup.ExitCode)); see $env:LOCALAPPDATA\SquirrelTemp\Squirrel-Install.log." }
Confirm-Installation
Write-Output "Installed: $target"
