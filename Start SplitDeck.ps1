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

function Test-IsSplitDeck {
    try {
        $resp = Invoke-RestMethod -Uri $HealthUrl -TimeoutSec 2
        return ($resp.status -eq "ok" -and $resp.app -eq "splitdeck")
    } catch {
        return $false
    }
}

function Show-UserError {
    param([string]$Message)
    Write-Host $Message -ForegroundColor Red
    try {
        Add-Type -AssemblyName PresentationFramework -ErrorAction SilentlyContinue
        [System.Windows.MessageBox]::Show($Message, "SplitDeck", "OK", "Warning") | Out-Null
    } catch {
        # Console fallback only
    }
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

if (Test-PortOpen -TargetPort $Port) {
    if (Test-IsSplitDeck) {
        Write-Host "SplitDeck is already running on $BaseUrl. Opening app window..."
        Open-SplitDeckWindow
        exit 0
    } else {
        Show-UserError "Port $Port is already in use by another program (not SplitDeck). Please close that program and try again."
        exit 1
    }
}

if (-not (Test-Path $PythonExe)) {
    Show-UserError "Python venv not found at $PythonExe. Run venv setup first."
    exit 1
}

Write-Host "Starting SplitDeck server on $BaseUrl..."
Start-Process -FilePath $PythonExe `
    -ArgumentList @("-m", "uvicorn", "app.main:app", "--host", "127.0.0.1", "--port", "$Port") `
    -WorkingDirectory $RootDir `
    -WindowStyle Minimized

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

Open-SplitDeckWindow
