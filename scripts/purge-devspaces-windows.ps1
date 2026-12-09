# SPDX-License-Identifier: MIT
# © 2026 Hannes Stauss (scalarion@nimblescape.com)
# Licensed under the MIT License. See LICENSE in the repository root for details.

<#
.SYNOPSIS
For developers only: removes everything of nimblescape Devspaces from this Windows computer, for the test of a clean
install, and on request WSL too.

.DESCRIPTION
This script is for the tests of a clean install of Devspaces on a development computer. It is not a part of the
extension. CONTRIBUTING.md has the one command line that downloads it from GitHub and runs it:

  powershell -NoProfile -ExecutionPolicy Bypass -Command "[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor 3072; irm https://raw.githubusercontent.com/nimblescape/devspaces-vscode/main/scripts/purge-devspaces-windows.ps1 | iex"

Part 1 removes, for the Windows user that runs the script, without administrator rights:
  1. the scheduled task "nimblescape Devspaces WSL <SID of the user>", and the start entry
     "nimblescape Devspaces WSL devspaces" of older versions (HKCU\...\CurrentVersion\Run);
  2. the WSL distribution "devspaces" (wsl --unregister), with every devspace in it and the changes that were not
     pushed, and its Start menu shortcut and Windows Terminal profile when WSL left them;
  3. the Docker context "devspaces", and "currentContext" in config.json of the Docker CLI when it names that context;
  4. the containers, volumes and images of Devspaces on the Docker engine of this computer (Docker Desktop), when it
     runs: the objects with a label of Devspaces, and the volumes whose names start with "devspaces-";
  5. the folder %LOCALAPPDATA%\nimblescape\devspaces, and %LOCALAPPDATA%\nimblescape when it is empty then;
  6. the SSH key of Devspaces, %USERPROFILE%\.ssh\devspaces_ed25519 and devspaces_ed25519.pub;
  7. in VS Code and VS Code Insiders, for the ID nimblescape.nimblescape-devspaces-2 and the old ID
     nimblescape.nimblescape-devspaces: the extension itself (in every profile), its downloaded VSIX files, its
     folders in globalStorage (the records of Devspaces, the list of remote hosts, the Docker CLI of Devspaces) and in
     workspaceStorage, its global state and the state of its views in state.vscdb, its logs, and every setting
     "devspaces.*" in the settings.json of each profile (the rest of each file stays as it is, with its comments);
  8. the temporary folders "devspaces-*" in %TEMP%.
Part 1 keeps the extension Dev Containers, Docker Desktop, every other WSL distribution, and everything on remote
Docker hosts (devspaces there, and the line of the SSH key in their authorized_keys).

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

Close VS Code before you run the script: a running VS Code would write its files again.

The script runs in Windows PowerShell 5.1 and in PowerShell 7. From the command line above, and from any other run
with Invoke-Expression, it ends without "exit", so that it never closes the window of PowerShell.

.PARAMETER Force
Removes without the first question (part 1).

.PARAMETER RemoveWsl
Answers yes to the question of part 2: WSL is removed completely.

.PARAMETER KeepWsl
Answers no to the question of part 2: WSL stays.

.EXAMPLE
powershell -NoProfile -ExecutionPolicy Bypass -File .\purge-devspaces-windows.ps1 -Force -KeepWsl

Removes everything of Devspaces without a question, and keeps WSL.
#>
[CmdletBinding()]
param(
  [switch]$Force,
  [switch]$RemoveWsl,
  [switch]$KeepWsl
)

function Invoke-DevspacesPurge([bool]$Force, [bool]$RemoveWsl, [bool]$KeepWsl) {
  # Inside this function, so that a run with Invoke-Expression does not change the session of the caller.
  Set-StrictMode -Version 2.0
  $ErrorActionPreference = 'Stop'

  # The names that Devspaces uses on Windows (src/core/docker/dockerHost.ts, wslTask.ts, wslSetup.ts,
  # src/core/vm/dockerContext.ts, src/core/sshKey.ts, src/core/names.ts).
  $DistributionName = 'devspaces'
  $TaskPrefix = 'nimblescape Devspaces WSL'
  $OldStartEntry = 'nimblescape Devspaces WSL devspaces'
  $RunKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'
  $LxssKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Lxss'
  $ContextName = 'devspaces'
  $KeyFile = 'devspaces_ed25519'
  $ExtensionIds = @('nimblescape.nimblescape-devspaces-2', 'nimblescape.nimblescape-devspaces')
  # The folders and the downloaded VSIX files of an extension are named <id>-<version>.
  $ExtensionFolderPattern = '^nimblescape\.nimblescape-devspaces(-2)?-\d+\.\d'
  $SettingPrefix = 'devspaces.'
  # A label of Devspaces on a Docker object: nimblescape.devspaces.*, or devspaces.* of older versions.
  $DockerLabelPattern = '(^|,)(nimblescape\.)?devspaces\.'
  $VsCodeProducts = @(
    @{ Name = 'Code'; Cli = 'code.cmd'; Install = 'Microsoft VS Code'; Extensions = '.vscode' },
    @{ Name = 'Code - Insiders'; Cli = 'code-insiders.cmd'; Install = 'Microsoft VS Code Insiders'; Extensions = '.vscode-insiders' }
  )
  # wsl.exe writes UTF-8 instead of UTF-16 with this variable (WSL 0.64 and later).
  $env:WSL_UTF8 = '1'

  $problems = New-Object System.Collections.Generic.List[string]

  function Write-Step([string]$Text) {
    Write-Host ''
    Write-Host "== $Text" -ForegroundColor Cyan
  }

  function Write-Done([string]$Text) {
    Write-Host "   $Text"
  }

  function Write-Problem([string]$Text) {
    Write-Host "   PROBLEM: $Text" -ForegroundColor Yellow
    $problems.Add($Text)
  }

  # True when the answer to $Question is y or yes; the default is no. A byte order mark before the answer (from a
  # pipe of Windows PowerShell into PowerShell 7) does not count.
  function Confirm-Answer([string]$Question) {
    $answer = Read-Host "$Question [y/N]"
    return ($null -ne $answer) -and ($answer.Replace([string][char]0xFEFF, '').Trim() -match '^(y|yes)$')
  }

  # Runs a program and returns its exit code and its output (standard output and standard error), as lines and as
  # text. A program that writes to standard error does not stop the script.
  function Invoke-Program([string]$File, [string[]]$Arguments) {
    $previous = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
      $lines = @(& $File @Arguments 2>&1 | ForEach-Object { ([string]$_) -replace "`0", '' } | Where-Object { $_.Trim() -ne '' })
      return [pscustomobject]@{ ExitCode = $LASTEXITCODE; Lines = $lines; Output = ($lines -join [Environment]::NewLine) }
    } finally {
      $ErrorActionPreference = $previous
    }
  }

  # True when $Object has the property $Name. The indexer of Properties gives $null for a missing name, also under
  # Set-StrictMode and for an object without properties, where .Properties.Name would fail.
  function Test-Property([object]$Object, [string]$Name) {
    return ($null -ne $Object) -and ($null -ne $Object.PSObject.Properties[$Name])
  }

  # The full path of a program on the PATH, or $null.
  function Get-Program([string]$Name) {
    $command = Get-Command $Name -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($null -ne $command) { return $command.Source }
    return $null
  }

  # The full path of wsl.exe, or $null when WSL is not installed.
  function Get-WslExe {
    $found = Get-Program 'wsl.exe'
    if ($null -ne $found) { return $found }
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

  # The WSL distributions of this Windows user from the registry: their name, the folder of their virtual disk, the
  # package of the Microsoft Store that installed them, and the Start menu shortcut and the Windows Terminal profile
  # that WSL wrote for them (the last three empty when there is none).
  function Get-WslDistributions {
    if (-not (Test-Path -LiteralPath $LxssKey)) { return @() }
    $result = @()
    foreach ($key in Get-ChildItem -LiteralPath $LxssKey -ErrorAction SilentlyContinue) {
      $values = Get-ItemProperty -LiteralPath $key.PSPath -ErrorAction SilentlyContinue
      if (-not (Test-Property $values 'DistributionName')) { continue }
      $item = [ordered]@{ Name = [string]$values.DistributionName; BasePath = ''; Package = ''; Shortcut = ''; TerminalProfile = '' }
      foreach ($pair in @(@('BasePath', 'BasePath'), @('Package', 'PackageFamilyName'), @('Shortcut', 'ShortcutPath'), @('TerminalProfile', 'TerminalProfilePath'))) {
        if (Test-Property $values $pair[1]) { $item[$pair[0]] = [string]$values.($pair[1]) }
      }
      $result += [pscustomobject]$item
    }
    return $result
  }

  # Removes a file or a folder with all its content; a file that a program still holds gets a second try after 3 s.
  function Remove-Path([string]$Path, [string]$What) {
    if ([string]::IsNullOrEmpty($Path) -or -not (Test-Path -LiteralPath $Path)) { return }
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

  # Removes the distribution with all its files (wsl --unregister), then its shortcut and profile when WSL left them.
  function Remove-Distribution([string]$Wsl, [object]$Distribution) {
    $name = $Distribution.Name
    $result = Invoke-Program $Wsl @('--unregister', $name)
    if ($result.ExitCode -ne 0) {
      Write-Problem "wsl --unregister $name failed (exit code $($result.ExitCode)): $($result.Output)"
      return
    }
    Write-Done "Removed the WSL distribution $name with all its files."
    Remove-Path $Distribution.Shortcut "the Start menu shortcut of $name"
    Remove-Path $Distribution.TerminalProfile "the Windows Terminal profile of $name"
  }

  # Writes $Text as UTF-8 without a byte order mark, which the Docker CLI cannot read.
  function Write-Utf8File([string]$Path, [string]$Text) {
    [System.IO.File]::WriteAllText($Path, $Text, (New-Object System.Text.UTF8Encoding $false))
  }

  # Returns $Text, a JSON file with comments (JSONC, as settings.json of VS Code), without the members of its top-level
  # object whose names start with $Prefix: a member alone on its line goes with its line. All other text stays as it
  # is. Returns $null when the text is not an object that this scanner understands.
  function Remove-JsoncMembers([string]$Text, [string]$Prefix) {
    $n = $Text.Length
    $tokens = New-Object System.Collections.Generic.List[object]
    $i = 0
    while ($i -lt $n) {
      $c = $Text[$i]
      if ([char]::IsWhiteSpace($c)) { $i++; continue }
      if ($c -eq '/' -and $i + 1 -lt $n -and $Text[$i + 1] -eq '/') {
        $i = $Text.IndexOf("`n", $i)
        if ($i -lt 0) { $i = $n }
        continue
      }
      if ($c -eq '/' -and $i + 1 -lt $n -and $Text[$i + 1] -eq '*') {
        $end = $Text.IndexOf('*/', $i + 2)
        if ($end -lt 0) { return $null }
        $i = $end + 2
        continue
      }
      if ('{}[]:,'.IndexOf($c) -ge 0) {
        $tokens.Add([pscustomobject]@{ Kind = [string]$c; Start = $i; End = $i + 1; Text = '' })
        $i++
        continue
      }
      if ($c -eq '"') {
        $j = $i + 1
        while ($j -lt $n -and $Text[$j] -ne '"') {
          if ($Text[$j] -eq '\') { $j++ }
          $j++
        }
        if ($j -ge $n) { return $null }
        $tokens.Add([pscustomobject]@{ Kind = 's'; Start = $i; End = $j + 1; Text = $Text.Substring($i + 1, $j - $i - 1) })
        $i = $j + 1
        continue
      }
      # A number, true, false or null.
      $j = $i
      while ($j -lt $n -and -not [char]::IsWhiteSpace($Text[$j]) -and '{}[]:,/"'.IndexOf($Text[$j]) -lt 0) { $j++ }
      if ($j -eq $i) { return $null }
      $tokens.Add([pscustomobject]@{ Kind = 'v'; Start = $i; End = $j; Text = '' })
      $i = $j
    }
    if ($tokens.Count -lt 2 -or $tokens[0].Kind -ne '{') { return $null }

    $members = New-Object System.Collections.Generic.List[object]
    $k = 1
    while ($tokens[$k].Kind -ne '}') {
      if ($tokens[$k].Kind -ne 's' -or $k + 2 -ge $tokens.Count -or $tokens[$k + 1].Kind -ne ':') { return $null }
      $key = $tokens[$k]
      # The value: one token, or a group from { or [ to its end.
      $v = $k + 2
      $depth = 0
      do {
        if ($v -ge $tokens.Count) { return $null }
        $kind = $tokens[$v].Kind
        if ($kind -eq '{' -or $kind -eq '[') { $depth++ }
        elseif ($kind -eq '}' -or $kind -eq ']') { $depth-- }
        elseif ($depth -eq 0 -and ($kind -eq ',' -or $kind -eq ':')) { return $null }
        if ($depth -lt 0) { return $null }
        $v++
      } while ($depth -gt 0)
      $comma = $null
      if ($v -lt $tokens.Count -and $tokens[$v].Kind -eq ',') { $comma = $tokens[$v]; $v++ }
      $members.Add([pscustomobject]@{ KeyStart = $key.Start; ValueEnd = $tokens[$v - 1].End; Comma = $comma; Drop = $key.Text.StartsWith($Prefix, [StringComparison]::Ordinal) })
      if ($null -ne $comma) { $members[$members.Count - 1].ValueEnd = $tokens[$v - 2].End }
      $k = $v
      if ($k -ge $tokens.Count) { return $null }
      if ($null -eq $comma -and $tokens[$k].Kind -ne '}') { return $null }
    }
    if ($k -ne $tokens.Count - 1) { return $null }
    if (@($members | Where-Object { $_.Drop }).Count -eq 0) { return $Text }

    $spans = New-Object System.Collections.Generic.List[object]
    $lastKept = -1
    for ($m = 0; $m -lt $members.Count; $m++) {
      if (-not $members[$m].Drop) { $lastKept = $m }
    }
    foreach ($member in $members) {
      if (-not $member.Drop) { continue }
      $start = $member.KeyStart
      $end = $member.ValueEnd
      if ($null -ne $member.Comma) { $end = $member.Comma.End }
      # The whole line, when the member is alone on it (with spaces and a comment // after it).
      $lineStart = $start
      while ($lineStart -gt 0 -and ($Text[$lineStart - 1] -eq ' ' -or $Text[$lineStart - 1] -eq "`t")) { $lineStart-- }
      $lineEnd = $end
      while ($lineEnd -lt $n -and ($Text[$lineEnd] -eq ' ' -or $Text[$lineEnd] -eq "`t")) { $lineEnd++ }
      if ($lineEnd + 1 -lt $n -and $Text[$lineEnd] -eq '/' -and $Text[$lineEnd + 1] -eq '/') {
        $lineEnd = $Text.IndexOf("`n", $lineEnd)
        if ($lineEnd -lt 0) { $lineEnd = $n }
      }
      if ($lineEnd -lt $n -and $Text[$lineEnd] -eq "`r") { $lineEnd++ }
      $aloneOnLine = ($lineStart -eq 0 -or $Text[$lineStart - 1] -eq "`n") -and ($lineEnd -ge $n -or $Text[$lineEnd] -eq "`n")
      if ($aloneOnLine) {
        $start = $lineStart
        $end = [Math]::Min($lineEnd + 1, $n)
      }
      $spans.Add([pscustomobject]@{ Start = $start; End = $end })
    }
    # Without its last members, the last member that stays loses its comma.
    if ($members[$members.Count - 1].Drop -and $lastKept -ge 0 -and $null -ne $members[$lastKept].Comma) {
      $spans.Add([pscustomobject]@{ Start = $members[$lastKept].Comma.Start; End = $members[$lastKept].Comma.End })
    }
    $result = $Text
    foreach ($span in @($spans | Sort-Object -Property Start -Descending)) {
      $result = $result.Remove($span.Start, $span.End - $span.Start)
    }
    return $result
  }

  # Runs $Sql on the SQLite database $File with winsqlite3.dll of Windows (Windows 10 and later) and returns the
  # number of changed rows.
  function Invoke-Sqlite([string]$File, [string]$Sql) {
    if (-not ('DevspacesPurge.Sqlite' -as [type])) {
      Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
namespace DevspacesPurge {
  public static class Sqlite {
    [DllImport("winsqlite3.dll", EntryPoint = "sqlite3_open16", CharSet = CharSet.Unicode)]
    static extern int Open(string file, out IntPtr db);
    [DllImport("winsqlite3.dll", EntryPoint = "sqlite3_close")]
    static extern int Close(IntPtr db);
    [DllImport("winsqlite3.dll", EntryPoint = "sqlite3_busy_timeout")]
    static extern int BusyTimeout(IntPtr db, int milliseconds);
    [DllImport("winsqlite3.dll", EntryPoint = "sqlite3_exec")]
    static extern int Exec(IntPtr db, byte[] sql, IntPtr callback, IntPtr argument, IntPtr error);
    [DllImport("winsqlite3.dll", EntryPoint = "sqlite3_changes")]
    static extern int Changes(IntPtr db);
    [DllImport("winsqlite3.dll", EntryPoint = "sqlite3_errmsg16")]
    static extern IntPtr ErrorMessage(IntPtr db);
    public static int Execute(string file, string sql) {
      IntPtr db;
      int code = Open(file, out db);
      try {
        if (code != 0) throw new Exception("SQLite cannot open the file (" + code + "): " + Marshal.PtrToStringUni(ErrorMessage(db)));
        BusyTimeout(db, 5000);
        code = Exec(db, System.Text.Encoding.UTF8.GetBytes(sql + "\0"), IntPtr.Zero, IntPtr.Zero, IntPtr.Zero);
        if (code != 0) throw new Exception("SQLite failed (" + code + "): " + Marshal.PtrToStringUni(ErrorMessage(db)));
        return Changes(db);
      } finally {
        if (db != IntPtr.Zero) Close(db);
      }
    }
  }
}
'@
    }
    return [DevspacesPurge.Sqlite]::Execute($File, $Sql)
  }

  function Test-Administrator {
    $principal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
    return $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
  }

  # --- Checks before part 1 ------------------------------------------------------------------------------------------

  if ($PSVersionTable.PSEdition -eq 'Core' -and -not $IsWindows) {
    Write-Host 'This script runs only on Windows.' -ForegroundColor Red
    return 2
  }
  if ($RemoveWsl -and $KeepWsl) {
    Write-Host 'Use -RemoveWsl or -KeepWsl, not both.' -ForegroundColor Red
    return 2
  }
  foreach ($variable in @('LOCALAPPDATA', 'APPDATA', 'USERPROFILE', 'TEMP')) {
    if ([string]::IsNullOrEmpty([Environment]::GetEnvironmentVariable($variable))) {
      Write-Host "$variable is not set: this script runs only on Windows, as the Windows user of the test." -ForegroundColor Red
      return 2
    }
  }
  $running = @(Get-Process -Name @('Code', 'Code - Insiders') -ErrorAction SilentlyContinue)
  if ($running.Count -gt 0) {
    Write-Host 'VS Code runs. Close every window of VS Code (and VS Code Insiders), then run this script again.' -ForegroundColor Red
    return 2
  }

  $devspacesRoot = Join-Path $env:LOCALAPPDATA 'nimblescape\devspaces'
  $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
  $taskName = "$TaskPrefix $sid"
  $ours = @(Get-WslDistributions | Where-Object { $_.Name -eq $DistributionName })

  Write-Host 'This script removes everything of nimblescape Devspaces from this computer, for the test of a clean install:'
  Write-Host "  - the scheduled task ""$taskName"""
  if ($ours.Count -gt 0) {
    Write-Host "  - the WSL distribution ""$DistributionName"" ($($ours[0].BasePath)), with every devspace in it and the changes that you did not push"
  }
  Write-Host "  - the Docker context ""$ContextName"", and the containers, volumes and images of Devspaces on the Docker engine of this computer"
  Write-Host "  - the folder $devspacesRoot and the SSH key $(Join-Path $env:USERPROFILE ".ssh\$KeyFile")"
  Write-Host '  - in VS Code: the extension Devspaces in every profile, its settings "devspaces.*", its state, storage, logs and downloaded VSIX files'
  Write-Host '  - the temporary folders "devspaces-*"'
  foreach ($product in $VsCodeProducts) {
    if (Test-Path -LiteralPath (Join-Path $env:APPDATA "$($product.Name)\User\sync")) {
      Write-Host "  NOTE: $($product.Name) has used Settings Sync. While it is on, VS Code sends the removal of the extension and of the settings to your other computers at its next start. Turn off Settings Sync first if you do not want that." -ForegroundColor Yellow
    }
  }
  Write-Host 'Then it asks whether WSL is removed too.'
  if (-not $Force) {
    if (-not (Confirm-Answer 'Remove Devspaces from this computer?')) {
      Write-Host 'Nothing was removed.'
      return 0
    }
  }

  # --- Part 1: Devspaces ---------------------------------------------------------------------------------------------

  Write-Step 'The scheduled task'
  $schtasks = Join-Path $env:SystemRoot 'System32\schtasks.exe'
  $query = Invoke-Program $schtasks @('/Query', '/TN', $taskName)
  if ($query.ExitCode -eq 0) {
    # A running task holds the distribution; /End stops it first.
    $null = Invoke-Program $schtasks @('/End', '/TN', $taskName)
    $deleted = Invoke-Program $schtasks @('/Delete', '/TN', $taskName, '/F')
    if ($deleted.ExitCode -eq 0) { Write-Done "Removed the scheduled task ""$taskName""." }
    else { Write-Problem "schtasks /Delete failed (exit code $($deleted.ExitCode)): $($deleted.Output)" }
  } else {
    Write-Done "There is no scheduled task ""$taskName""."
  }
  $run = Get-ItemProperty -LiteralPath $RunKey -ErrorAction SilentlyContinue
  if (Test-Property $run $OldStartEntry) {
    try {
      Remove-ItemProperty -LiteralPath $RunKey -Name $OldStartEntry
      Write-Done "Removed the start entry ""$OldStartEntry"" of an older version."
    } catch {
      Write-Problem "The start entry ""$OldStartEntry"" could not be removed: $($_.Exception.Message)"
    }
  }

  Write-Step "The WSL distribution $DistributionName"
  $wslExe = Get-WslExe
  if ($ours.Count -eq 0) {
    Write-Done "There is no WSL distribution $DistributionName."
  } elseif ($null -eq $wslExe) {
    Write-Problem "The registry names a WSL distribution $DistributionName, but wsl.exe is missing, so it cannot be removed."
  } else {
    $null = Invoke-Program $wslExe @('--terminate', $DistributionName)
    Remove-Distribution $wslExe $ours[0]
  }

  Write-Step "The Docker context $ContextName"
  $dockerConfig = $env:DOCKER_CONFIG
  if ([string]::IsNullOrEmpty($dockerConfig)) { $dockerConfig = Join-Path $env:USERPROFILE '.docker' }
  $sha = [System.Security.Cryptography.SHA256]::Create()
  $hash = -join ($sha.ComputeHash([System.Text.Encoding]::UTF8.GetBytes($ContextName)) | ForEach-Object { $_.ToString('x2') })
  $contextFolder = Join-Path $dockerConfig "contexts\meta\$hash"
  $configFile = Join-Path $dockerConfig 'config.json'
  if (Test-Path -LiteralPath $configFile) {
    try {
      # ReadAllText drops a byte order mark.
      $text = [System.IO.File]::ReadAllText($configFile)
      $config = $text | ConvertFrom-Json
      if ((Test-Property $config 'currentContext') -and $config.currentContext -eq $ContextName) {
        # Only the property currentContext goes; the rest of the file stays as it is. ConvertTo-Json would write it
        # again in another form, and Windows PowerShell 5.1 can write a list as an object there.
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
  if (Test-Path -LiteralPath $contextFolder) {
    Remove-Path $contextFolder "the Docker context $ContextName"
  } else {
    Write-Done "There is no Docker context $ContextName."
  }
  Remove-Path (Join-Path $dockerConfig "contexts\tls\$hash") "the TLS files of the Docker context $ContextName"

  Write-Step 'The containers, volumes and images of Devspaces on the Docker engine of this computer'
  $docker = Get-Program 'docker.exe'
  if ($null -eq $docker) {
    Write-Done 'There is no Docker CLI on this computer.'
  } else {
    $endpoint = $env:DOCKER_HOST
    if ([string]::IsNullOrEmpty($endpoint)) { $endpoint = (Invoke-Program $docker @('context', 'inspect', '--format', '{{.Endpoints.docker.Host}}')).Output.Trim() }
    if (-not $endpoint.StartsWith('npipe:', [StringComparison]::OrdinalIgnoreCase)) {
      Write-Done "The Docker CLI uses the engine ""$endpoint"", which is not on this computer, so it stays as it is."
    } elseif ((Invoke-Program $docker @('version', '--format', '{{.Server.Version}}')).ExitCode -ne 0) {
      Write-Done 'No Docker engine answers on this computer (Docker Desktop does not run). To remove the objects of older versions of Devspaces there, start Docker Desktop and run the script again.'
    } else {
      $containers = @((Invoke-Program $docker @('ps', '--all', '--no-trunc', '--format', '{{.ID}}|{{.Labels}}')).Lines |
          ForEach-Object { , ($_ -split '\|', 2) } | Where-Object { $_.Count -gt 1 -and $_[1] -match $DockerLabelPattern } | ForEach-Object { $_[0] })
      if ($containers.Count -gt 0) {
        $result = Invoke-Program $docker (@('rm', '--force', '--volumes') + $containers)
        if ($result.ExitCode -eq 0) { Write-Done "Removed $($containers.Count) container(s) of Devspaces." }
        else { Write-Problem "docker rm failed (exit code $($result.ExitCode)): $($result.Output)" }
      }
      $volumes = @((Invoke-Program $docker @('volume', 'ls', '--format', '{{.Name}}|{{.Labels}}')).Lines |
          ForEach-Object { , ($_ -split '\|', 2) } | Where-Object { $_[0].StartsWith('devspaces-') -or ($_.Count -gt 1 -and $_[1] -match $DockerLabelPattern) } | ForEach-Object { $_[0] })
      if ($volumes.Count -gt 0) {
        $result = Invoke-Program $docker (@('volume', 'rm', '--force') + $volumes)
        if ($result.ExitCode -eq 0) { Write-Done "Removed $($volumes.Count) volume(s) of Devspaces: $($volumes -join ', ')" }
        else { Write-Problem "docker volume rm failed (exit code $($result.ExitCode)): $($result.Output)" }
      }
      $imageIds = @((Invoke-Program $docker @('image', 'ls', '--all', '--no-trunc', '--quiet')).Lines | Select-Object -Unique)
      $images = @()
      if ($imageIds.Count -gt 0) {
        $images = @((Invoke-Program $docker (@('image', 'inspect', '--format', '{{.Id}}|{{range $k, $v := .Config.Labels}}{{$k}},{{end}}') + $imageIds)).Lines |
            ForEach-Object { , ($_ -split '\|', 2) } | Where-Object { $_.Count -gt 1 -and $_[1] -match $DockerLabelPattern } | ForEach-Object { $_[0] })
      }
      if ($images.Count -gt 0) {
        $result = Invoke-Program $docker (@('image', 'rm', '--force') + $images)
        if ($result.ExitCode -eq 0) { Write-Done "Removed $($images.Count) image(s) of Devspaces." }
        else { Write-Problem "docker image rm failed (exit code $($result.ExitCode)): $($result.Output)" }
      }
      if ($containers.Count + $volumes.Count + $images.Count -eq 0) { Write-Done "The Docker engine $endpoint has no object of Devspaces." }
    }
  }

  Write-Step 'The folder of Devspaces'
  $users = @(Get-WslDistributions | Where-Object { Test-PathInside $_.BasePath $devspacesRoot })
  if ($users.Count -gt 0) {
    Write-Problem "The folder $devspacesRoot stays: the WSL distribution $(($users | ForEach-Object { $_.Name }) -join ', ') has its virtual disk there."
  } elseif (Test-Path -LiteralPath $devspacesRoot) {
    Remove-Path $devspacesRoot 'the folder of Devspaces'
    $nimblescape = Split-Path -Parent $devspacesRoot
    if ((Test-Path -LiteralPath $nimblescape) -and @(Get-ChildItem -LiteralPath $nimblescape -Force).Count -eq 0) {
      Remove-Path $nimblescape 'the empty folder nimblescape'
    }
  } else {
    Write-Done "There is no folder $devspacesRoot."
  }

  Write-Step 'The SSH key of Devspaces'
  $found = $false
  foreach ($file in @($KeyFile, "$KeyFile.pub")) {
    $path = Join-Path $env:USERPROFILE ".ssh\$file"
    if (Test-Path -LiteralPath $path) {
      $found = $true
      Remove-Path $path 'the SSH key of Devspaces'
    }
  }
  if (-not $found) { Write-Done 'There is no SSH key of Devspaces.' }

  foreach ($product in $VsCodeProducts) {
    $productName = $product.Name
    $data = Join-Path $env:APPDATA $productName
    $extensions = Join-Path $env:USERPROFILE "$($product.Extensions)\extensions"
    if (-not (Test-Path -LiteralPath $data) -and -not (Test-Path -LiteralPath $extensions)) { continue }
    Write-Step "Devspaces in $productName"

    # The extension: the command line of VS Code removes it from the list of extensions; the folders of the
    # extension go in every case, also for the other profiles.
    $folders = @()
    if (Test-Path -LiteralPath $extensions) {
      $folders = @(Get-ChildItem -LiteralPath $extensions -Directory -Force | Where-Object { $_.Name -match $ExtensionFolderPattern })
    }
    if ($folders.Count -gt 0) {
      $cli = $null
      foreach ($candidate in @((Join-Path $env:LOCALAPPDATA "Programs\$($product.Install)\bin\$($product.Cli)"), (Join-Path $env:ProgramFiles "$($product.Install)\bin\$($product.Cli)"))) {
        if ($null -eq $cli -and (Test-Path -LiteralPath $candidate)) { $cli = $candidate }
      }
      if ($null -eq $cli) { $cli = Get-Program $product.Cli }
      if ($null -ne $cli) {
        foreach ($id in $ExtensionIds) {
          if (@($folders | Where-Object { $_.Name -match ('^' + [regex]::Escape($id) + '-\d+\.\d') }).Count -eq 0) { continue }
          $result = Invoke-Program $cli @('--uninstall-extension', $id)
          if ($result.ExitCode -eq 0) { Write-Done "Uninstalled the extension $id." }
          else { Write-Done "The command line of $productName did not uninstall $id (exit code $($result.ExitCode)); its folder goes below." }
        }
      }
      foreach ($folder in $folders) { Remove-Path $folder.FullName 'the extension' }
    }
    $vsixFolder = Join-Path $data 'CachedExtensionVSIXs'
    if (Test-Path -LiteralPath $vsixFolder) {
      foreach ($item in @(Get-ChildItem -LiteralPath $vsixFolder -Force | Where-Object { $_.Name -match $ExtensionFolderPattern })) {
        Remove-Path $item.FullName 'the downloaded VSIX file'
      }
    }

    # The user folders: the default profile and every other profile.
    $userFolder = Join-Path $data 'User'
    $profileFolders = @($userFolder)
    if (Test-Path -LiteralPath (Join-Path $userFolder 'profiles')) {
      $profileFolders += @(Get-ChildItem -LiteralPath (Join-Path $userFolder 'profiles') -Directory -Force | ForEach-Object { $_.FullName })
    }
    $databases = @()
    foreach ($profileFolder in $profileFolders) {
      foreach ($id in $ExtensionIds) {
        Remove-Path (Join-Path $profileFolder "globalStorage\$id") "the global storage of $id"
      }
      $databases += @(Join-Path $profileFolder 'globalStorage\state.vscdb')
      $settings = Join-Path $profileFolder 'settings.json'
      if (Test-Path -LiteralPath $settings) {
        try {
          $text = [System.IO.File]::ReadAllText($settings)
          $newText = Remove-JsoncMembers $text $SettingPrefix
          $again = $null
          if ($null -ne $newText) { $again = Remove-JsoncMembers $newText $SettingPrefix }
          if ($null -eq $newText -or $null -eq $again -or $again -cne $newText) {
            Write-Problem "The settings ""$SettingPrefix*"" in $settings could not be removed: the script cannot read the file. Remove them by hand."
          } elseif ($newText -cne $text) {
            Write-Utf8File $settings $newText
            Write-Done "Removed the settings ""$SettingPrefix*"" from $settings."
          }
        } catch {
          Write-Problem "$settings could not be read or written: $($_.Exception.Message)"
        }
      }
    }
    $workspaces = Join-Path $userFolder 'workspaceStorage'
    if (Test-Path -LiteralPath $workspaces) {
      foreach ($workspace in @(Get-ChildItem -LiteralPath $workspaces -Directory -Force)) {
        foreach ($id in $ExtensionIds) {
          Remove-Path (Join-Path $workspace.FullName $id) "the workspace storage of $id"
        }
        $databases += @(Join-Path $workspace.FullName 'state.vscdb')
      }
    }
    # The global state of the extension (its key is its ID) and the state of the views of Devspaces (keys with
    # "devspaces", the ID of its view container), also in the backup copy of each database.
    $removedRows = 0
    foreach ($database in $databases) {
      foreach ($file in @($database, "$database.backup")) {
        if (-not (Test-Path -LiteralPath $file)) { continue }
        try {
          $removedRows += Invoke-Sqlite $file "DELETE FROM ItemTable WHERE key LIKE '%nimblescape%' OR key LIKE '%devspaces%';"
        } catch {
          Write-Problem "The state of Devspaces in $file could not be removed: $($_.Exception.Message)"
        }
      }
    }
    if ($removedRows -gt 0) { Write-Done "Removed $removedRows entries of Devspaces from the state databases of $productName." }
    $logs = Join-Path $data 'logs'
    if (Test-Path -LiteralPath $logs) {
      foreach ($folder in @(Get-ChildItem -LiteralPath $logs -Directory -Recurse -Force -ErrorAction SilentlyContinue | Where-Object { $ExtensionIds -contains $_.Name })) {
        Remove-Path $folder.FullName 'the log of the extension'
      }
    }
  }

  Write-Step 'The temporary folders of Devspaces'
  $temporary = @(Get-ChildItem -LiteralPath $env:TEMP -Force -ErrorAction SilentlyContinue | Where-Object { $_.Name -like 'devspaces-*' })
  foreach ($item in $temporary) { Remove-Path $item.FullName 'the temporary folder' }
  if ($temporary.Count -eq 0) { Write-Done "There is no temporary folder of Devspaces in $env:TEMP." }

  # --- Part 2: WSL ---------------------------------------------------------------------------------------------------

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
    Write-Problem 'Docker Desktop runs and would start its WSL distributions again, so WSL was not removed. Quit Docker Desktop, then run the script again and answer yes to the question about WSL.'
    $removeWslNow = $false
  } elseif (-not $removeWslNow) {
    Write-Step 'WSL stays installed.'
  }
  if ($removeWslNow) {
    Write-Step 'The WSL distributions of your Windows user'
    $all = @(Get-WslDistributions)
    $wslExe = Get-WslExe
    if ($null -ne $wslExe) {
      $null = Invoke-Program $wslExe @('--shutdown')
      foreach ($distribution in $all) { Remove-Distribution $wslExe $distribution }
    } elseif ($all.Count -gt 0) {
      Write-Problem 'wsl.exe is missing, so the WSL distributions cannot be unregistered; their registry entries and folders are removed below.'
    }
    # wsl --unregister deletes the virtual disk. The folder of a distribution can be any folder (wsl --import takes
    # one), so it goes only when it is empty now.
    foreach ($distribution in $all) {
      $folder = Get-NormalPath $distribution.BasePath
      if ($folder -eq '' -or -not (Test-Path -LiteralPath $folder)) { continue }
      if (@(Get-ChildItem -LiteralPath $folder -Force -ErrorAction SilentlyContinue).Count -eq 0) {
        Remove-Path $folder "the empty folder of the WSL distribution $($distribution.Name)"
      } else {
        Write-Done "The folder $folder of the WSL distribution $($distribution.Name) stays: it is not empty."
      }
    }
    # The apps of the Microsoft Store that installed a distribution, in Windows PowerShell: its module Appx works
    # reliably only there.
    $windowsPowerShell = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
    foreach ($family in @($all | Where-Object { $_.Package -ne '' } | ForEach-Object { $_.Package } | Select-Object -Unique)) {
      $result = Invoke-Program $windowsPowerShell @('-NoProfile', '-Command', "`$ErrorActionPreference = 'Stop'; Get-AppxPackage | Where-Object { `$_.PackageFamilyName -eq '$family' } | Remove-AppxPackage")
      if ($result.ExitCode -eq 0) { Write-Done "Removed the app $family, which installed a WSL distribution." }
      else { Write-Problem "The app $family could not be removed: $($result.Output)" }
    }

    Write-Step 'The WSL settings of your Windows user'
    foreach ($file in @('.wslconfig', '.wslgconfig')) {
      Remove-Path (Join-Path $env:USERPROFILE $file) 'the WSL settings'
    }
    Remove-Path (Join-Path $env:LOCALAPPDATA 'wsl') 'the folder of WSL'
    Remove-Path $LxssKey 'the registry key of the WSL distributions'

    Write-Step 'The WSL package and the Windows features (administrator rights)'
    # The part with administrator rights runs in Windows PowerShell (its modules Appx and Dism work reliably only
    # there) from its own text, because a run from the command line of CONTRIBUTING.md has no script file.
    $systemPart = @'
Set-StrictMode -Version 2.0
$ErrorActionPreference = 'Stop'
$env:WSL_UTF8 = '1'
$problems = New-Object System.Collections.Generic.List[string]
function Write-Done([string]$Text) { Write-Host "   $Text" }
function Write-Problem([string]$Text) { Write-Host "   PROBLEM: $Text" -ForegroundColor Yellow; $problems.Add($Text) }
try {
  $wsl = Join-Path $env:SystemRoot 'System32\wsl.exe'
  if (Test-Path -LiteralPath $wsl) {
    $ErrorActionPreference = 'Continue'
    $output = (& $wsl --uninstall 2>&1 | ForEach-Object { ([string]$_) -replace "`0", '' }) -join ' '
    $code = $LASTEXITCODE
    $ErrorActionPreference = 'Stop'
    if ($code -eq 0) { Write-Done 'wsl --uninstall removed the WSL package.' }
    else { Write-Done "wsl --uninstall ended with exit code ${code}: $output" }
  }
  foreach ($root in @('HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall', 'HKLM:\SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall')) {
    if (-not (Test-Path -LiteralPath $root)) { continue }
    foreach ($key in Get-ChildItem -LiteralPath $root -ErrorAction SilentlyContinue) {
      $values = Get-ItemProperty -LiteralPath $key.PSPath -ErrorAction SilentlyContinue
      if ($null -eq $values -or $null -eq $values.PSObject.Properties['DisplayName']) { continue }
      $name = [string]$values.DisplayName
      if (-not $name.StartsWith('Windows Subsystem for Linux')) { continue }
      if ($key.PSChildName -notmatch '^\{[0-9A-Fa-f-]{36}\}$') {
        Write-Problem "The program ""$name"" is no Windows Installer package; remove it in Settings > Apps."
        continue
      }
      # msiexec.exe is no console program, so only Start-Process -Wait waits for its end; 3010 asks for a restart.
      $msiexec = Start-Process -FilePath (Join-Path $env:SystemRoot 'System32\msiexec.exe') -ArgumentList "/x $($key.PSChildName) /qn /norestart" -Wait -PassThru
      if ($msiexec.ExitCode -eq 0 -or $msiexec.ExitCode -eq 3010) { Write-Done "Removed the program ""$name"" ($($key.PSChildName))." }
      else { Write-Problem "msiexec /x $($key.PSChildName) (""$name"") failed with exit code $($msiexec.ExitCode)." }
    }
  }
  try {
    foreach ($package in @(Get-AppxPackage -AllUsers -Name 'MicrosoftCorporationII.WindowsSubsystemForLinux')) {
      try {
        Remove-AppxPackage -Package $package.PackageFullName -AllUsers
        Write-Done "Removed the app $($package.PackageFullName)."
      } catch {
        Write-Problem "The app $($package.PackageFullName) could not be removed: $($_.Exception.Message)"
      }
    }
  } catch {
    Write-Problem "The apps of WSL could not be listed: $($_.Exception.Message)"
  }
  foreach ($feature in @('Microsoft-Windows-Subsystem-Linux', 'VirtualMachinePlatform')) {
    try {
      $state = [string](Get-WindowsOptionalFeature -Online -FeatureName $feature).State
      if ($state -like 'Disable*') {
        Write-Done "The Windows feature $feature is off ($state)."
        continue
      }
      $null = Disable-WindowsOptionalFeature -Online -FeatureName $feature -NoRestart
      Write-Done "Turned off the Windows feature $feature."
    } catch {
      Write-Problem "The Windows feature $feature could not be turned off: $($_.Exception.Message)"
    }
  }
} catch {
  Write-Problem $_.Exception.Message
}
if ($pause) {
  Write-Host ''
  if ($problems.Count -gt 0) { Write-Host 'Some steps failed; see PROBLEM above.' -ForegroundColor Yellow }
  else { Write-Host 'The WSL package is removed, and the features are off. Restart Windows to finish.' -ForegroundColor Green }
  $null = Read-Host 'Press Enter to close this window'
}
if ($problems.Count -gt 0) { exit 1 }
exit 0
'@
    $admin = Test-Administrator
    # In a window of its own (Windows asks for administrator rights), it waits for Enter before it closes.
    $text = '$pause = $' + (-not $admin).ToString().ToLowerInvariant() + "`n" + $systemPart
    $encoded = [Convert]::ToBase64String([System.Text.Encoding]::Unicode.GetBytes($text))
    $arguments = "-NoProfile -ExecutionPolicy Bypass -EncodedCommand $encoded"
    try {
      if ($admin) {
        $process = Start-Process -FilePath $windowsPowerShell -ArgumentList $arguments -NoNewWindow -Wait -PassThru
      } else {
        Write-Done 'Windows asks for administrator rights; a second window removes the WSL package and turns off the features.'
        $process = Start-Process -FilePath $windowsPowerShell -ArgumentList $arguments -Verb RunAs -Wait -PassThru
      }
      if ($process.ExitCode -eq 0) { Write-Done 'The WSL package is removed, and the Windows features of WSL are off.' }
      else { Write-Problem "The part with administrator rights ended with exit code $($process.ExitCode); its PROBLEM lines said why." }
    } catch {
      Write-Problem "Windows did not start the part with administrator rights: $($_.Exception.Message)"
    }
  }

  Write-Host ''
  if ($problems.Count -gt 0) {
    Write-Host "Done, with $($problems.Count) problem(s):" -ForegroundColor Yellow
    foreach ($problem in $problems) { Write-Host "  - $problem" -ForegroundColor Yellow }
    return 1
  }
  if ($removeWslNow) { Write-Host 'Devspaces and WSL are removed. Restart Windows before the next test.' -ForegroundColor Green }
  else { Write-Host 'Devspaces is removed. WSL stays installed. You can test a clean install now.' -ForegroundColor Green }
  return 0
}

# Only the exit code counts: Write-Host writes the messages, and other output of the function is not shown.
$purgeExitCode = @(Invoke-DevspacesPurge -Force ([bool]$Force) -RemoveWsl ([bool]$RemoveWsl) -KeepWsl ([bool]$KeepWsl))[-1]
if ([string]::IsNullOrEmpty($PSCommandPath)) {
  # Invoke-Expression (the command line of CONTRIBUTING.md): no exit, which would close the window of PowerShell.
  $global:LASTEXITCODE = $purgeExitCode
} else {
  exit $purgeExitCode
}
