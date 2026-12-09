# SPDX-License-Identifier: MIT
# © 2026 Hannes Stauss (scalarion@nimblescape.com)
# Licensed under the MIT License. See LICENSE in the repository root for details.

<#
.SYNOPSIS
For tests only: removes everything that nimblescape Devspaces created on this Windows computer, and on request WSL too.

.DESCRIPTION
This script is for the tests of a new setup of Devspaces on Windows. It is not a part of the extension. For users,
"Remove Devspaces from This Computer..." in VS Code does the removal with its own checks.

Part 1 removes, for the Windows user that runs the script, without administrator rights:
  1. the scheduled task "nimblescape Devspaces WSL <SID of the user>" of Task Scheduler, and the start entry
     "nimblescape Devspaces WSL devspaces" of older versions of Devspaces (HKCU\...\CurrentVersion\Run);
  2. the WSL distribution "devspaces" that Devspaces set up (wsl --unregister), with every devspace in it and the
     changes that were not pushed. A distribution "devspaces" that Devspaces did not set up is removed only after a
     question of its own;
  3. the Docker context "devspaces" of Devspaces (only a context with "Devspaces" in its description); when it is
     the current context, the Docker CLI uses the context "default" afterwards;
  4. the folder %LOCALAPPDATA%\nimblescape\devspaces, and %LOCALAPPDATA%\nimblescape when it is empty then;
  5. the storage of the extension in VS Code and VS Code Insiders, for the ID nimblescape.nimblescape-devspaces-2
     and the old ID nimblescape.nimblescape-devspaces: the folders in globalStorage (the records of Devspaces, the
     list of remote hosts, the Docker CLI of Devspaces) and in workspaceStorage.
Part 1 keeps the installed extension, the settings of VS Code, the SSH key ~\.ssh\devspaces_ed25519, Docker Desktop,
and every other WSL distribution.

Part 2 runs only when you answer yes to its question (the default is no), or with -RemoveWsl. It removes WSL
completely, so that nothing of it is left:
  1. every WSL distribution of the Windows user that runs the script, with all its files (wsl --unregister), also
     the distributions of Docker Desktop, and the apps of the Microsoft Store that installed a distribution;
  2. the WSL settings of that user: %USERPROFILE%\.wslconfig, %USERPROFILE%\.wslgconfig, the folder
     %LOCALAPPDATA%\wsl and the registry key HKCU\Software\Microsoft\Windows\CurrentVersion\Lxss;
  3. with administrator rights (Windows asks for them in a second window): the WSL package (wsl --uninstall, then
     every installed program whose name starts with "Windows Subsystem for Linux", and the app of the Microsoft
     Store), and the Windows features "Windows Subsystem for Linux" (Microsoft-Windows-Subsystem-Linux) and
     "Virtual Machine Platform" (VirtualMachinePlatform).
Restart Windows after part 2. The distributions of other Windows users stay registered, but cannot run without WSL.

Close VS Code before you run the script: a running VS Code would write the records of Devspaces again.

.PARAMETER Force
Removes without the first question (part 1).

.PARAMETER RemoveWsl
Answers yes to the question of part 2: WSL is removed completely.

.PARAMETER KeepWsl
Answers no to the question of part 2: WSL stays.

.EXAMPLE
powershell -NoProfile -ExecutionPolicy Bypass -File .\purge-devspaces-windows.ps1

Asks before part 1, and then whether WSL is removed too.

.EXAMPLE
powershell -NoProfile -ExecutionPolicy Bypass -File .\purge-devspaces-windows.ps1 -Force -KeepWsl

Removes the files of Devspaces without a question, and keeps WSL.
#>
[CmdletBinding()]
param(
  [switch]$Force,
  [switch]$RemoveWsl,
  [switch]$KeepWsl,
  # Internal: the part of the removal of WSL that needs administrator rights. The script starts itself with it.
  [switch]$WslSystemPart
)

Set-StrictMode -Version 2.0
$ErrorActionPreference = 'Stop'

# The modules Appx and Dism of Windows work reliably only in Windows PowerShell 5.1, which every Windows has: from
# PowerShell 7, the script runs itself again there, with the same switches.
if ($PSVersionTable.PSEdition -eq 'Core') {
  if (-not $IsWindows) {
    Write-Host 'This script runs only on Windows.' -ForegroundColor Red
    exit 2
  }
  $windowsPowerShell = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
  $forward = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $PSCommandPath)
  foreach ($name in @('Force', 'RemoveWsl', 'KeepWsl', 'WslSystemPart')) {
    if ($PSBoundParameters.ContainsKey($name) -and $PSBoundParameters[$name]) { $forward += "-$name" }
  }
  & $windowsPowerShell @forward
  exit $LASTEXITCODE
}

# The names that Devspaces uses on Windows (src/core/docker/dockerHost.ts, wslTask.ts, wslSetup.ts, dockerContext.ts).
$DistributionName = 'devspaces'
$TaskPrefix = 'nimblescape Devspaces WSL'
$OldStartEntry = 'nimblescape Devspaces WSL devspaces'
$RunKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'
$LxssKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Lxss'
$ContextName = 'devspaces'
$ExtensionIds = @('nimblescape.nimblescape-devspaces-2', 'nimblescape.nimblescape-devspaces')
$VsCodeProducts = @('Code', 'Code - Insiders')
$WslFeatures = @('Microsoft-Windows-Subsystem-Linux', 'VirtualMachinePlatform')
# wsl.exe writes UTF-8 instead of UTF-16 with this variable (WSL 0.64 and later).
$env:WSL_UTF8 = '1'

$script:Problems = New-Object System.Collections.Generic.List[string]

function Write-Step([string]$Text) {
  Write-Host ''
  Write-Host "== $Text" -ForegroundColor Cyan
}

function Write-Done([string]$Text) {
  Write-Host "   $Text"
}

function Write-Problem([string]$Text) {
  Write-Host "   PROBLEM: $Text" -ForegroundColor Yellow
  $script:Problems.Add($Text)
}

# True when the answer to $Question is y or yes; the default is no.
function Confirm-Answer([string]$Question) {
  $answer = Read-Host "$Question [y/N]"
  return ($null -ne $answer) -and ($answer.Trim() -match '^(y|yes)$')
}

# Runs a program and returns its exit code and its output (standard output and standard error) as lines. A program
# that writes to standard error does not stop the script.
function Invoke-Program([string]$File, [string[]]$Arguments) {
  $previous = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  try {
    $lines = & $File @Arguments 2>&1 | ForEach-Object { ([string]$_) -replace "`0", '' } | Where-Object { $_.Trim() -ne '' }
    return [pscustomobject]@{ ExitCode = $LASTEXITCODE; Output = (@($lines) -join [Environment]::NewLine) }
  } finally {
    $ErrorActionPreference = $previous
  }
}

# True when $Object has the property $Name. The indexer of Properties gives $null for a missing name, also under
# Set-StrictMode and for an object without properties, where .Properties.Name would fail.
function Test-Property([object]$Object, [string]$Name) {
  return ($null -ne $Object) -and ($null -ne $Object.PSObject.Properties[$Name])
}

# The full path of wsl.exe, or $null when WSL is not installed.
function Get-WslExe {
  $command = Get-Command 'wsl.exe' -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($null -ne $command) { return $command.Source }
  $system = Join-Path $env:SystemRoot 'System32\wsl.exe'
  if (Test-Path -LiteralPath $system) { return $system }
  return $null
}

# A path without the prefix \\?\ and without a separator at its end, for comparisons.
function Get-NormalPath([string]$Path) {
  if ([string]::IsNullOrEmpty($Path)) { return '' }
  $text = $Path
  if ($text.StartsWith('\\?\UNC\')) { $text = '\\' + $text.Substring(8) }
  elseif ($text.StartsWith('\\?\')) { $text = $text.Substring(4) }
  try { $text = [System.IO.Path]::GetFullPath($text) } catch { }
  return $text.TrimEnd('\')
}

# True when $Path is $Folder or a path inside it (without regard to case).
function Test-PathInside([string]$Path, [string]$Folder) {
  $p = Get-NormalPath $Path
  $f = Get-NormalPath $Folder
  if ($p -eq '' -or $f -eq '') { return $false }
  return $p.Equals($f, [StringComparison]::OrdinalIgnoreCase) -or $p.StartsWith($f + '\', [StringComparison]::OrdinalIgnoreCase)
}

# The WSL distributions of this Windows user from the registry: their name, the folder of their virtual disk, and the
# package of the Microsoft Store that installed them (when there is one).
function Get-WslDistributions {
  if (-not (Test-Path -LiteralPath $LxssKey)) { return @() }
  $result = @()
  foreach ($key in Get-ChildItem -LiteralPath $LxssKey -ErrorAction SilentlyContinue) {
    $values = Get-ItemProperty -LiteralPath $key.PSPath -ErrorAction SilentlyContinue
    if ($null -eq $values) { continue }
    if (-not (Test-Property $values 'DistributionName')) { continue }
    $basePath = ''
    if (Test-Property $values 'BasePath') { $basePath = [string]$values.BasePath }
    $package = ''
    if (Test-Property $values 'PackageFamilyName') { $package = [string]$values.PackageFamilyName }
    $result += [pscustomobject]@{ Name = [string]$values.DistributionName; BasePath = $basePath; Package = $package }
  }
  return $result
}

# Removes a folder with all its content; a file that a program still holds gets a second try after 3 seconds.
function Remove-Folder([string]$Path, [string]$What) {
  if (-not (Test-Path -LiteralPath $Path)) { return }
  for ($try = 1; $try -le 2; $try++) {
    try {
      Remove-Item -LiteralPath $Path -Recurse -Force
      Write-Done "Removed $What`: $Path"
      return
    } catch {
      if ($try -eq 2) { Write-Problem "$What could not be removed ($Path): $($_.Exception.Message)" }
      else { Start-Sleep -Seconds 3 }
    }
  }
}

# Removes the distribution $Name with all its files (wsl --unregister).
function Remove-Distribution([string]$Wsl, [string]$Name) {
  $result = Invoke-Program $Wsl @('--unregister', $Name)
  if ($result.ExitCode -eq 0) { Write-Done "Removed the WSL distribution $Name with all its files." }
  else { Write-Problem "wsl --unregister $Name failed (exit code $($result.ExitCode)): $($result.Output)" }
}

# Writes $Text as UTF-8 without a byte order mark, which the Docker CLI cannot read.
function Write-Utf8File([string]$Path, [string]$Text) {
  [System.IO.File]::WriteAllText($Path, $Text, (New-Object System.Text.UTF8Encoding $false))
}

function Test-Administrator {
  $principal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
  return $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

# --- Part 2, with administrator rights: the WSL package and the Windows features -------------------------------------

function Invoke-WslSystemPart {
  Write-Step 'The WSL package'
  $wsl = Get-WslExe
  if ($null -ne $wsl) {
    $result = Invoke-Program $wsl @('--uninstall')
    if ($result.ExitCode -eq 0) { Write-Done 'wsl --uninstall removed the WSL package.' }
    else { Write-Done "wsl --uninstall ended with exit code $($result.ExitCode): $($result.Output)" }
  }
  $uninstallKeys = @(
    'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall',
    'HKLM:\SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall'
  )
  foreach ($root in $uninstallKeys) {
    if (-not (Test-Path -LiteralPath $root)) { continue }
    foreach ($key in Get-ChildItem -LiteralPath $root -ErrorAction SilentlyContinue) {
      $values = Get-ItemProperty -LiteralPath $key.PSPath -ErrorAction SilentlyContinue
      if (-not (Test-Property $values 'DisplayName')) { continue }
      $name = [string]$values.DisplayName
      if (-not $name.StartsWith('Windows Subsystem for Linux')) { continue }
      if ($key.PSChildName -notmatch '^\{[0-9A-Fa-f-]{36}\}$') {
        Write-Problem "The program ""$name"" is no Windows Installer package; remove it in Settings > Apps."
        continue
      }
      # msiexec.exe is no console program, so only Start-Process -Wait waits for its end.
      $msiexec = Start-Process -FilePath (Join-Path $env:SystemRoot 'System32\msiexec.exe') -ArgumentList "/x $($key.PSChildName) /qn /norestart" -Wait -PassThru
      # 3010: the removal needs a restart of Windows.
      if ($msiexec.ExitCode -eq 0 -or $msiexec.ExitCode -eq 3010) { Write-Done "Removed the program ""$name"" ($($key.PSChildName))." }
      else { Write-Problem "msiexec /x $($key.PSChildName) (""$name"") failed with exit code $($msiexec.ExitCode)." }
    }
  }
  try {
    $packages = @(Get-AppxPackage -AllUsers -Name 'MicrosoftCorporationII.WindowsSubsystemForLinux' -ErrorAction Stop)
    foreach ($package in $packages) {
      try {
        Remove-AppxPackage -Package $package.PackageFullName -AllUsers -ErrorAction Stop
        Write-Done "Removed the app $($package.PackageFullName)."
      } catch {
        Write-Problem "The app $($package.PackageFullName) could not be removed: $($_.Exception.Message)"
      }
    }
  } catch {
    Write-Problem "The apps of WSL could not be listed: $($_.Exception.Message)"
  }

  Write-Step 'The Windows features of WSL'
  foreach ($feature in $WslFeatures) {
    try {
      $state = (Get-WindowsOptionalFeature -Online -FeatureName $feature -ErrorAction Stop).State
      if ($state -eq 'Disabled' -or $state -eq 'DisabledWithPayloadRemoved') {
        Write-Done "The feature $feature is off."
        continue
      }
      Disable-WindowsOptionalFeature -Online -FeatureName $feature -NoRestart -ErrorAction Stop | Out-Null
      Write-Done "Turned off the feature $feature."
    } catch {
      Write-Problem "The feature $feature could not be turned off: $($_.Exception.Message)"
    }
  }
}

if ($WslSystemPart) {
  try {
    Invoke-WslSystemPart
  } catch {
    Write-Problem $_.Exception.Message
  }
  Write-Host ''
  if ($script:Problems.Count -gt 0) { Write-Host 'Some steps failed; see PROBLEM above.' -ForegroundColor Yellow }
  else { Write-Host 'WSL is removed. Restart Windows to finish.' -ForegroundColor Green }
  Read-Host 'Press Enter to close this window' | Out-Null
  if ($script:Problems.Count -gt 0) { exit 1 }
  exit 0
}

# --- Checks before part 1 --------------------------------------------------------------------------------------------

if ($RemoveWsl -and $KeepWsl) {
  Write-Host 'Use -RemoveWsl or -KeepWsl, not both.' -ForegroundColor Red
  exit 2
}
if ([string]::IsNullOrEmpty($env:LOCALAPPDATA) -or [string]::IsNullOrEmpty($env:APPDATA)) {
  Write-Host 'LOCALAPPDATA or APPDATA is not set: this script runs only on Windows, as the Windows user of the test.' -ForegroundColor Red
  exit 2
}
$running = @(Get-Process -Name $VsCodeProducts -ErrorAction SilentlyContinue)
if ($running.Count -gt 0) {
  Write-Host 'VS Code runs. Close every window of VS Code (and VS Code Insiders), then run this script again.' -ForegroundColor Red
  exit 2
}

$devspacesRoot = Join-Path $env:LOCALAPPDATA 'nimblescape\devspaces'
$wslFolder = Join-Path $devspacesRoot 'wsl'
$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$taskName = "$TaskPrefix $sid"

Write-Host 'This script removes nimblescape Devspaces from this computer, for the test of a new setup:'
Write-Host "  - the scheduled task ""$taskName"""
Write-Host "  - the WSL distribution ""$DistributionName"" of Devspaces, with every devspace in it and the changes that you did not push"
Write-Host "  - the Docker context ""$ContextName"" of Devspaces"
Write-Host "  - the folder $devspacesRoot"
Write-Host '  - the storage of the extension in VS Code (records, list of remote hosts, Docker CLI of Devspaces)'
Write-Host 'Then it asks whether WSL is removed too.'
if (-not $Force) {
  if (-not (Confirm-Answer 'Remove Devspaces from this computer?')) {
    Write-Host 'Nothing was removed.'
    exit 0
  }
}

# --- Part 1: Devspaces -----------------------------------------------------------------------------------------------

Write-Step 'The scheduled task'
$schtasks = Join-Path $env:SystemRoot 'System32\schtasks.exe'
$query = Invoke-Program $schtasks @('/Query', '/TN', $taskName)
if ($query.ExitCode -eq 0) {
  # A running task holds the distribution; /End stops it first.
  Invoke-Program $schtasks @('/End', '/TN', $taskName) | Out-Null
  $deleted = Invoke-Program $schtasks @('/Delete', '/TN', $taskName, '/F')
  if ($deleted.ExitCode -eq 0) { Write-Done "Removed the scheduled task ""$taskName""." }
  else { Write-Problem "schtasks /Delete failed (exit code $($deleted.ExitCode)): $($deleted.Output)" }
} else {
  Write-Done "There is no scheduled task ""$taskName""."
}
$run = Get-ItemProperty -LiteralPath $RunKey -ErrorAction SilentlyContinue
if (Test-Property $run $OldStartEntry) {
  Remove-ItemProperty -LiteralPath $RunKey -Name $OldStartEntry
  Write-Done "Removed the start entry ""$OldStartEntry"" of an older version."
}

Write-Step "The WSL distribution $DistributionName"
$wslExe = Get-WslExe
$ours = @(Get-WslDistributions | Where-Object { $_.Name -eq $DistributionName })
if ($ours.Count -eq 0) {
  Write-Done "There is no WSL distribution $DistributionName."
} elseif ($null -eq $wslExe) {
  Write-Problem "The registry names a WSL distribution $DistributionName, but wsl.exe is missing, so it cannot be removed."
} else {
  $distribution = $ours[0]
  if (Test-PathInside $distribution.BasePath $wslFolder) {
    Invoke-Program $wslExe @('--terminate', $DistributionName) | Out-Null
    Remove-Distribution $wslExe $DistributionName
  } else {
    Write-Host "   The WSL distribution $DistributionName was not set up by Devspaces: its virtual disk is in $($distribution.BasePath)."
    if (Confirm-Answer "   Remove this distribution $DistributionName with all its files too?") {
      Remove-Distribution $wslExe $DistributionName
    } else {
      Write-Done "The WSL distribution $DistributionName stays."
    }
  }
}

Write-Step "The Docker context $ContextName"
$dockerConfig = $env:DOCKER_CONFIG
if ([string]::IsNullOrEmpty($dockerConfig)) { $dockerConfig = Join-Path $env:USERPROFILE '.docker' }
$sha = [System.Security.Cryptography.SHA256]::Create()
$hash = -join ($sha.ComputeHash([System.Text.Encoding]::UTF8.GetBytes($ContextName)) | ForEach-Object { $_.ToString('x2') })
$contextFolder = Join-Path $dockerConfig "contexts\meta\$hash"
$metaFile = Join-Path $contextFolder 'meta.json'
if (-not (Test-Path -LiteralPath $metaFile)) {
  Write-Done "There is no Docker context $ContextName."
} else {
  $description = ''
  try {
    $meta = Get-Content -LiteralPath $metaFile -Raw | ConvertFrom-Json
    if ((Test-Property $meta 'Metadata') -and (Test-Property $meta.Metadata 'Description')) {
      $description = [string]$meta.Metadata.Description
    }
  } catch {
    Write-Problem "The Docker context $ContextName could not be read ($metaFile): $($_.Exception.Message)"
  }
  if ($description -notmatch 'Devspaces') {
    Write-Done "The Docker context $ContextName stays: its description ""$description"" does not name Devspaces."
  } else {
    $configFile = Join-Path $dockerConfig 'config.json'
    if (Test-Path -LiteralPath $configFile) {
      try {
        # ReadAllText drops a byte order mark.
        $text = [System.IO.File]::ReadAllText($configFile)
        $config = $text | ConvertFrom-Json
        if ((Test-Property $config 'currentContext') -and $config.currentContext -eq $ContextName) {
          # Only the property currentContext goes; the rest of the file stays as it is. ConvertTo-Json would write
          # it again in another form, and Windows PowerShell 5.1 can write a list as an object there.
          $newText = $null
          $patterns = @(
            ('"currentContext"\s*:\s*"' + $ContextName + '"\s*,\s*'),
            (',\s*"currentContext"\s*:\s*"' + $ContextName + '"'),
            ('"currentContext"\s*:\s*"' + $ContextName + '"')
          )
          foreach ($pattern in $patterns) {
            $hits = [regex]::Matches($text, $pattern)
            if ($hits.Count -eq 1) {
              $newText = $text.Remove($hits[0].Index, $hits[0].Length)
              break
            }
          }
          $check = $null
          if ($null -ne $newText) { $check = $newText | ConvertFrom-Json }
          if ($null -eq $check -or (Test-Property $check 'currentContext')) {
            Write-Problem "The current Docker context in $configFile stays ""$ContextName"": the script could not remove it. Run ""docker context use default"" after the script."
          } else {
            Write-Utf8File $configFile $newText
            Write-Done "The Docker CLI uses the context ""default"" again (currentContext removed from $configFile)."
          }
        }
      } catch {
        Write-Problem "$configFile could not be read or written: $($_.Exception.Message)"
      }
    }
    Remove-Folder $contextFolder "the Docker context $ContextName"
    Remove-Folder (Join-Path $dockerConfig "contexts\tls\$hash") "the TLS files of the Docker context $ContextName"
  }
}

Write-Step 'The folder of Devspaces'
$users = @(Get-WslDistributions | Where-Object { Test-PathInside $_.BasePath $devspacesRoot })
if ($users.Count -gt 0) {
  Write-Problem "The folder $devspacesRoot stays: the WSL distribution $(($users | ForEach-Object { $_.Name }) -join ', ') has its virtual disk there."
} elseif (Test-Path -LiteralPath $devspacesRoot) {
  Remove-Folder $devspacesRoot 'the folder of Devspaces'
  $nimblescape = Split-Path -Parent $devspacesRoot
  if ((Test-Path -LiteralPath $nimblescape) -and @(Get-ChildItem -LiteralPath $nimblescape -Force).Count -eq 0) {
    Remove-Folder $nimblescape 'the empty folder nimblescape'
  }
} else {
  Write-Done "There is no folder $devspacesRoot."
}

Write-Step 'The storage of the extension in VS Code'
$found = $false
foreach ($product in $VsCodeProducts) {
  $userFolder = Join-Path $env:APPDATA "$product\User"
  foreach ($id in $ExtensionIds) {
    $global = Join-Path $userFolder "globalStorage\$id"
    if (Test-Path -LiteralPath $global) {
      $found = $true
      Remove-Folder $global "the global storage of $id in $product"
    }
    $workspaces = Join-Path $userFolder 'workspaceStorage'
    if (Test-Path -LiteralPath $workspaces) {
      foreach ($workspace in Get-ChildItem -LiteralPath $workspaces -Directory -ErrorAction SilentlyContinue) {
        $folder = Join-Path $workspace.FullName $id
        if (Test-Path -LiteralPath $folder) {
          $found = $true
          Remove-Folder $folder "the workspace storage of $id in $product"
        }
      }
    }
  }
}
if (-not $found) { Write-Done 'There is no storage of the extension.' }

# --- Part 2: WSL -----------------------------------------------------------------------------------------------------

$removeWslNow = $false
if ($RemoveWsl) {
  $removeWslNow = $true
} elseif (-not $KeepWsl) {
  $all = @(Get-WslDistributions)
  Write-Host ''
  Write-Host 'Remove WSL completely too? Nothing of WSL is left afterwards:'
  if ($all.Count -gt 0) {
    Write-Host "  - these WSL distributions of your Windows user are deleted with all their files: $(($all | ForEach-Object { $_.Name }) -join ', ')"
  } else {
    Write-Host '  - your Windows user has no WSL distribution now'
  }
  Write-Host '  - the WSL settings of your Windows user (.wslconfig, the folder %LOCALAPPDATA%\wsl, the registry key Lxss)'
  Write-Host '  - the WSL package and the Windows features "Windows Subsystem for Linux" and "Virtual Machine Platform"'
  Write-Host 'Docker Desktop and every other program that uses WSL stop working. Windows asks for administrator rights,'
  Write-Host 'and Windows must restart afterwards.'
  $removeWslNow = Confirm-Answer 'Remove WSL completely?'
}

if ($removeWslNow -and @(Get-Process -Name 'Docker Desktop' -ErrorAction SilentlyContinue).Count -gt 0) {
  Write-Problem 'Docker Desktop runs and would start its WSL distributions again, so WSL was not removed. Quit Docker Desktop, then run the script again with -Force -RemoveWsl.'
  $removeWslNow = $false
} elseif (-not $removeWslNow) {
  Write-Step 'WSL stays installed.'
}
if ($removeWslNow) {
  Write-Step 'The WSL distributions of your Windows user'
  $all = @(Get-WslDistributions)
  $wslExe = Get-WslExe
  if ($null -ne $wslExe) {
    Invoke-Program $wslExe @('--shutdown') | Out-Null
    foreach ($distribution in $all) { Remove-Distribution $wslExe $distribution.Name }
  } elseif ($all.Count -gt 0) {
    Write-Problem 'wsl.exe is missing, so the WSL distributions cannot be unregistered; their registry entries and folders are removed below.'
  }
  # wsl --unregister deletes the virtual disk. The folder of a distribution can be any folder (wsl --import takes one),
  # so it goes only when it is empty now.
  foreach ($distribution in $all) {
    $folder = Get-NormalPath $distribution.BasePath
    if ($folder -eq '' -or -not (Test-Path -LiteralPath $folder)) { continue }
    if (@(Get-ChildItem -LiteralPath $folder -Force -ErrorAction SilentlyContinue).Count -eq 0) {
      Remove-Folder $folder "the empty folder of the WSL distribution $($distribution.Name)"
    } else {
      Write-Done "The folder $folder of the WSL distribution $($distribution.Name) stays: it is not empty."
    }
  }
  $packages = @($all | Where-Object { $_.Package -ne '' } | ForEach-Object { $_.Package } | Select-Object -Unique)
  foreach ($family in $packages) {
    foreach ($app in @(Get-AppxPackage | Where-Object { $_.PackageFamilyName -eq $family })) {
      try {
        Remove-AppxPackage -Package $app.PackageFullName -ErrorAction Stop
        Write-Done "Removed the app $($app.Name), which installed a WSL distribution."
      } catch {
        Write-Problem "The app $($app.PackageFullName) could not be removed: $($_.Exception.Message)"
      }
    }
  }

  Write-Step 'The WSL settings of your Windows user'
  foreach ($file in @('.wslconfig', '.wslgconfig')) {
    $path = Join-Path $env:USERPROFILE $file
    if (Test-Path -LiteralPath $path) {
      try {
        Remove-Item -LiteralPath $path -Force
        Write-Done "Removed $path."
      } catch {
        Write-Problem "$path could not be removed: $($_.Exception.Message)"
      }
    }
  }
  Remove-Folder (Join-Path $env:LOCALAPPDATA 'wsl') 'the folder of WSL'
  if (Test-Path -LiteralPath $LxssKey) {
    try {
      Remove-Item -LiteralPath $LxssKey -Recurse -Force
      Write-Done "Removed the registry key $LxssKey."
    } catch {
      Write-Problem "The registry key $LxssKey could not be removed: $($_.Exception.Message)"
    }
  }

  Write-Step 'The WSL package and the Windows features (administrator rights)'
  if (Test-Administrator) {
    Invoke-WslSystemPart
  } else {
    Write-Done 'Windows asks for administrator rights; a second window removes the WSL package and turns off the features.'
    $shell = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
    $arguments = "-NoProfile -ExecutionPolicy Bypass -File `"$PSCommandPath`" -WslSystemPart"
    try {
      $process = Start-Process -FilePath $shell -ArgumentList $arguments -Verb RunAs -Wait -PassThru
      if ($process.ExitCode -eq 0) { Write-Done 'The window with administrator rights removed the WSL package and turned off the features.' }
      else { Write-Problem "The window with administrator rights ended with exit code $($process.ExitCode); its PROBLEM lines said why." }
    } catch {
      Write-Problem "Windows did not start the part with administrator rights: $($_.Exception.Message)"
    }
  }
}

Write-Host ''
if ($script:Problems.Count -gt 0) {
  Write-Host "Done, with $($script:Problems.Count) problem(s):" -ForegroundColor Yellow
  foreach ($problem in $script:Problems) { Write-Host "  - $problem" -ForegroundColor Yellow }
  exit 1
}
if ($removeWslNow) { Write-Host 'Devspaces and WSL are removed. Restart Windows before the next test.' -ForegroundColor Green }
else { Write-Host 'Devspaces is removed. WSL stays installed. You can test a new setup now.' -ForegroundColor Green }
exit 0
