# Gets the free speech model for live mode. Only needed once per computer. About 2 GB, everything stays on this laptop.
$ErrorActionPreference = "Stop"
$Work = if ($env:SPLITDECK_EARS_DIR) { $env:SPLITDECK_EARS_DIR } else { "C:\ai-stack\ear-test" }
$Py   = Join-Path $Work ".venv\Scripts\python.exe"

if ((Get-PSDrive C).Free -lt 6GB) { Write-Host "Less than 6 GB free on C:. Please make some space first."; exit 1 }
New-Item -ItemType Directory -Force (Join-Path $Work "models") | Out-Null
if (-not (Test-Path $Py)) {
    Write-Host "Preparing Python..."
    $Base = Join-Path $PSScriptRoot ".venv\Scripts\python.exe"
    if (-not (Test-Path $Base)) { $Base = (Get-Command python).Source }
    & $Base -m venv (Join-Path $Work ".venv")
    if ($LASTEXITCODE) { Write-Host "Python could not be prepared."; exit 1 }
}
Write-Host "Getting the speech program..."
& $Py -m pip install --quiet --disable-pip-version-check "faster-whisper==1.2.1" "av==19.1.0" "ctranslate2==4.9.5"
if ($LASTEXITCODE) { Write-Host "The download did not work."; exit 1 }
Write-Host "Getting the speech model (once)..."
$Model = "import ctranslate2, sys; from faster_whisper import download_model; download_model('large-v3-turbo' if ctranslate2.get_cuda_device_count() else 'small.en', cache_dir=sys.argv[1])"
& $Py -c $Model (Join-Path $Work "models")
if ($LASTEXITCODE) { Write-Host "The model could not be downloaded."; exit 1 }
Write-Host "Done. Open SplitDeck and press the microphone."
