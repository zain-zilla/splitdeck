param(
    [switch]$NoRun,
    [switch]$Quiet,     # started by the shortcut: no black window
    [switch]$Shortcut   # only makes the shortcut
)

$ErrorActionPreference = "Stop"

$RootDir = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $RootDir

$Port = 8765
$BaseUrl = "http://127.0.0.1:$Port"
$HealthUrl = "$BaseUrl/api/health"
$PythonExe = Join-Path $RootDir ".venv\Scripts\python.exe"

function Test-PortOpen {
    param([int]$TargetPort)
    try {
        $client = New-Object System.Net.Sockets.TcpClient
        $iar = $client.BeginConnect("127.0.0.1", $TargetPort, $null, $null)
        $connected = $iar.AsyncWaitHandle.WaitOne(400, $false)
        if ($connected) {
            $client.EndConnect($iar)
            $client.Close()
            return $true
        }
        $client.Close()
        return $false
    } catch {
        return $false
    }
}

function Get-SplitDeckHealth {
    try {
        $resp = Invoke-RestMethod -Uri $HealthUrl -TimeoutSec 2
        if ($resp.status -eq "ok" -and $resp.app -eq "splitdeck") {
            return $resp
        }
        return $null
    } catch {
        return $null
    }
}

function Test-IsSplitDeck {
    return ($null -ne (Get-SplitDeckHealth))
}

function Get-ExpectedCodeVersion {
    if (-not (Test-Path $PythonExe)) {
        return ""
    }
    try {
        $ver = & $PythonExe -c "from app.main import compute_code_version; print(compute_code_version())" 2>$null
        if ($LASTEXITCODE -eq 0 -and $ver) {
            return "$ver".Trim()
        }
    } catch {
        return ""
    }
    return ""
}

function Resolve-RunningSplitDeckAction {
    param(
        $Health,
        [string]$ExpectedCodeVersion
    )
    if ($null -eq $Health) {
        return "not_splitdeck"
    }
    $hasCodeVer = ($null -ne $Health.PSObject.Properties["code_version"]) -and (-not [string]::IsNullOrWhiteSpace([string]$Health.code_version))
    if (-not $hasCodeVer) {
        # Older SplitDeck server without code_version: treat as old and ask before stopping because we cannot see if it is busy.
        return "ask_legacy"
    }
    if (-not [string]::IsNullOrWhiteSpace($ExpectedCodeVersion) -and [string]$Health.code_version -eq $ExpectedCodeVersion) {
        return "reuse"
    }
    $isBusy = ($null -ne $Health.PSObject.Properties["busy"]) -and ([bool]$Health.busy)
    if ($isBusy) {
        return "wait_busy"
    }
    return "restart"
}

function Test-CodexLoggedIn {
    $codexCmd = Get-Command codex -ErrorAction SilentlyContinue
    if (-not $codexCmd) {
        return $false
    }
    try {
        $prevPref = $ErrorActionPreference
        $ErrorActionPreference = "Continue"
        & $codexCmd.Source login status 2>&1 | Out-Null
        $code = $LASTEXITCODE
        $ErrorActionPreference = $prevPref
        return ($code -eq 0)
    } catch {
        return $false
    }
}

function Resolve-DefaultGptMode {
    if (-not [string]::IsNullOrWhiteSpace($env:GPT_MODE)) {
        return $env:GPT_MODE.Trim().ToLower()
    }
    if (Test-CodexLoggedIn) {
        $env:GPT_MODE = "codex"
        Write-Host "GPT_MODE=codex (ChatGPT Codex login detected)." -ForegroundColor Green
        return "codex"
    }
    $env:GPT_MODE = "fake"
    Write-Host "GPT_MODE=fake (Codex is not logged in; run 'codex login' for real GPT)." -ForegroundColor Yellow
    return "fake"
}

function Show-UserError {
    param([string]$Message)
    Write-Host $Message -ForegroundColor Red
    try {
        Add-Type -AssemblyName PresentationFramework -ErrorAction SilentlyContinue
        # DefaultDesktopOnly: in front of all other windows, or nobody sees it.
        [System.Windows.MessageBox]::Show($Message, "SplitDeck", "OK", "Warning", "OK", "DefaultDesktopOnly") | Out-Null
    } catch {
        # Console fallback only
    }
}

function Confirm-StopLegacyServer {
    $msg = "An older SplitDeck server is running on port $Port without a code version, so we cannot tell if a round is currently running.`n`nStop the old SplitDeck server and start the new version?"
    try {
        Add-Type -AssemblyName PresentationFramework -ErrorAction SilentlyContinue
        $choice = [System.Windows.MessageBox]::Show($msg, "SplitDeck Update", "YesNo", "Question")
        return ($choice -eq [System.Windows.MessageBoxResult]::Yes)
    } catch {
        $ans = Read-Host "Old SplitDeck server running on port $Port (cannot check if busy). Stop it and restart? [y/N]"
        return ($ans -match "^[Yy]")
    }
}

function Stop-OnlySplitDeckServer {
    param(
        [int]$TargetPid = 0,
        [int]$TargetPort = 8765
    )
    if ($TargetPid -le 0) {
        try {
            $conn = Get-NetTCPConnection -LocalPort $TargetPort -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
            if ($conn) {
                $TargetPid = [int]$conn.OwningProcess
            }
        } catch {
            $TargetPid = 0
        }
    }
    if ($TargetPid -le 0) {
        return $false
    }

    # Verify the PID belongs to SplitDeck's uvicorn server before stopping it!
    try {
        $procInfo = Get-CimInstance Win32_Process -Filter "ProcessId = $TargetPid" -ErrorAction SilentlyContinue
        if ($null -eq $procInfo) {
            return $false
        }
        $cmdLine = [string]$procInfo.CommandLine
        $procName = [string]$procInfo.Name
        $isSplitDeckProc = ($procName -match "python") -and ($cmdLine -match "uvicorn") -and ($cmdLine -match "app\.main:app")
        if (-not $isSplitDeckProc) {
            Show-UserError "Refusing to stop PID $TargetPid ($procName) because it does not look like SplitDeck's server."
            return $false
        }
        Stop-Process -Id $TargetPid -Force -ErrorAction Stop
    } catch {
        return $false
    }

    for ($i = 0; $i -lt 20; $i++) {
        Start-Sleep -Milliseconds 400
        if (-not (Test-PortOpen -TargetPort $TargetPort)) {
            return $true
        }
    }
    return (-not (Test-PortOpen -TargetPort $TargetPort))
}

function Open-SplitDeckWindow {
    $edgeCandidates = @(
        @(
            (Get-Command msedge -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Source -ErrorAction SilentlyContinue),
            "C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
            "C:\Program Files\Microsoft\Edge\Application\msedge.exe"
        ) | Where-Object { $_ -and (Test-Path $_) }
    )

    if ($edgeCandidates.Count -gt 0) {
        Start-Process -FilePath $edgeCandidates[0] -ArgumentList "--app=$BaseUrl"
        return
    }

    $chrome = Get-Command chrome -ErrorAction SilentlyContinue
    if ($chrome) {
        Start-Process -FilePath $chrome.Source -ArgumentList "--app=$BaseUrl"
        return
    }

    Start-Process $BaseUrl
}

# Windows does not let a program in the background put a window in front. A short press on Alt allows it.
function Show-SplitDeckWindow {
    if (-not ("SplitDeckWindow" -as [type])) {
        Add-Type -TypeDefinition @"
using System;
using System.Text;
using System.Runtime.InteropServices;
public static class SplitDeckWindow {
    delegate bool Each(IntPtr window, IntPtr extra);
    [DllImport("user32.dll")] static extern bool EnumWindows(Each each, IntPtr extra);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr window, StringBuilder text, int size);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr window);
    [DllImport("user32.dll")] static extern bool IsIconic(IntPtr window);
    [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr window, int how);
    [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr window);
    [DllImport("user32.dll")] static extern void keybd_event(byte key, byte scan, uint flags, UIntPtr extra);
    public static bool Show(string title) {
        IntPtr found = IntPtr.Zero;
        EnumWindows(delegate(IntPtr window, IntPtr extra) {
            StringBuilder text = new StringBuilder(200);
            GetWindowText(window, text, 200);
            if (!IsWindowVisible(window) || text.ToString().IndexOf(title, StringComparison.Ordinal) < 0) return true;
            found = window;
            return false;
        }, IntPtr.Zero);
        if (found == IntPtr.Zero) return false;
        if (IsIconic(found)) ShowWindow(found, 9);
        keybd_event(18, 0, 0, UIntPtr.Zero);
        keybd_event(18, 0, 2, UIntPtr.Zero);
        SetForegroundWindow(found);
        return true;
    }
}
"@
    }
    # The dot in the title is written as a number, so this file stays plain ASCII.
    return [SplitDeckWindow]::Show("SplitDeck " + [char]0x00B7 + " Claude + Gemini")
}

# One window only: show the one that is there, or open one and bring it to the front.
function Show-SplitDeck {
    try {
        if (Show-SplitDeckWindow) { return }
        Open-SplitDeckWindow
        for ($i = 0; $i -lt 25; $i++) {
            Start-Sleep -Milliseconds 300
            if (Show-SplitDeckWindow) { return }
        }
    } catch {
        Open-SplitDeckWindow
    }
}

function New-SplitDeckShortcut {
    param([string[]]$Folders = @([Environment]::GetFolderPath("Desktop"), [Environment]::GetFolderPath("Programs")))
    $shell = New-Object -ComObject WScript.Shell
    foreach ($folder in $Folders) {
        $link = $shell.CreateShortcut((Join-Path $folder "SplitDeck.lnk"))
        $link.TargetPath = "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe"
        $link.Arguments = "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$(Join-Path $RootDir 'Start SplitDeck.ps1')`" -Quiet"
        $link.WorkingDirectory = $RootDir
        $link.IconLocation = (Join-Path $RootDir "static\splitdeck.ico")
        $link.WindowStyle = 7
        $link.Description = "Starts SplitDeck, or shows it when it is already open"
        $link.Save()
    }
    Write-Host "Done. SplitDeck is on your desktop and in the Start menu." -ForegroundColor Green
}

if ($NoRun) {
    return
}

if ($Shortcut) {
    New-SplitDeckShortcut
    exit 0
}

# Two quick double-clicks must not start two servers.
$startLock = New-Object System.Threading.Mutex($false, "Local\SplitDeckStart")
try { $mine = $startLock.WaitOne(0) } catch [System.Threading.AbandonedMutexException] { $mine = $true }
if (-not $mine) {
    try { Show-SplitDeckWindow | Out-Null } catch { }
    exit 0
}

if (-not (Test-Path $PythonExe)) {
    Show-UserError "Python venv not found at $PythonExe. Run venv setup first."
    exit 1
}

if (-not (Test-PortOpen -TargetPort 8770)) {
    # pythonw has no black window, and the OK box itself stays visible.
    $BoxExe = Join-Path $RootDir ".venv\Scripts\pythonw.exe"
    if (Test-Path $BoxExe) {
        Start-Process -FilePath $BoxExe -ArgumentList @("-m", "okbox.ok_box") -WorkingDirectory $RootDir
    } else {
        Start-Process -FilePath $PythonExe -ArgumentList @("-m", "okbox.ok_box") -WorkingDirectory $RootDir -WindowStyle Minimized
    }
}

$ExpectedCodeVersion = Get-ExpectedCodeVersion

if (Test-PortOpen -TargetPort $Port) {
    $health = Get-SplitDeckHealth
    if ($null -eq $health) {
        Show-UserError "Port $Port is already in use by another program (not SplitDeck). Please close that program and try again."
        exit 1
    }

    $action = Resolve-RunningSplitDeckAction -Health $health -ExpectedCodeVersion $ExpectedCodeVersion
    if ($action -eq "reuse") {
        Write-Host "SplitDeck (version $ExpectedCodeVersion) is already running on $BaseUrl. Opening app window..."
        Show-SplitDeck
        exit 0
    }

    if ($action -eq "ask_legacy") {
        if (-not (Confirm-StopLegacyServer)) {
            Write-Host "Keeping the existing SplitDeck server running. Opening app window..."
            Show-SplitDeck
            exit 0
        }
        $stopped = Stop-OnlySplitDeckServer -TargetPid 0 -TargetPort $Port
        if (-not $stopped) {
            Show-UserError "Could not cleanly stop the old SplitDeck server on port $Port. Please close it manually and retry."
            exit 1
        }
    } elseif ($action -eq "wait_busy" -and $Quiet) {
        # An AI is working on the old version. Show that window; the next start brings the new version.
        Show-SplitDeck
        exit 0
    } elseif ($action -eq "wait_busy") {
        Write-Host "An older SplitDeck server is running, and an AI round is currently in progress. Waiting for the round to finish..." -ForegroundColor Yellow
        while ($true) {
            Start-Sleep -Seconds 2
            $hNow = Get-SplitDeckHealth
            if ($null -eq $hNow) {
                break
            }
            $nowAction = Resolve-RunningSplitDeckAction -Health $hNow -ExpectedCodeVersion $ExpectedCodeVersion
            if ($nowAction -ne "wait_busy") {
                $health = $hNow
                break
            }
        }
        if (Test-PortOpen -TargetPort $Port) {
            $oldPid = if ($health -and $health.PSObject.Properties["pid"]) { [int]$health.pid } else { 0 }
            $stopped = Stop-OnlySplitDeckServer -TargetPid $oldPid -TargetPort $Port
            if (-not $stopped) {
                Show-UserError "Could not cleanly stop the old SplitDeck server on port $Port."
                exit 1
            }
        }
    } elseif ($action -eq "restart") {
        Write-Host "Updating SplitDeck server from $($health.code_version) to $ExpectedCodeVersion..."
        $oldPid = if ($health.PSObject.Properties["pid"]) { [int]$health.pid } else { 0 }
        $stopped = Stop-OnlySplitDeckServer -TargetPid $oldPid -TargetPort $Port
        if (-not $stopped) {
            Show-UserError "Could not cleanly stop the old SplitDeck server (PID $oldPid) on port $Port."
            exit 1
        }
    }
}

$resolvedGpt = Resolve-DefaultGptMode
Write-Host "Starting SplitDeck server on $BaseUrl (GPT_MODE=$resolvedGpt)..."
Start-Process -FilePath $PythonExe `
    -ArgumentList @("-m", "uvicorn", "app.main:app", "--host", "127.0.0.1", "--port", "$Port") `
    -WorkingDirectory $RootDir `
    -WindowStyle $(if ($Quiet) { "Hidden" } else { "Minimized" })

$ready = $false
for ($i = 0; $i -lt 30; $i++) {
    Start-Sleep -Milliseconds 500
    if (Test-IsSplitDeck) {
        $ready = $true
        break
    }
}

if (-not $ready) {
    Show-UserError "SplitDeck server did not respond on $HealthUrl in time. Try running: .\.venv\Scripts\python.exe -m uvicorn app.main:app --host 127.0.0.1 --port $Port"
    exit 1
}

Show-SplitDeck
