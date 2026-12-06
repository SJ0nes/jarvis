# Sets up Jarvis's local voices: speech-to-text (Whisper) and the Kokoro spoken voice.
# Run from any folder:  powershell -ExecutionPolicy Bypass -File <app folder>\voice\setup-voice.ps1
# Then close Jarvis and open it again. Safe to run again: an existing venv and model files are kept.
# Needs Python 3.13 (the py launcher, or python on PATH) and an internet connection.

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue' # Windows PowerShell 5.1 downloads very slowly with the progress bar on.

$root = Split-Path -Parent $PSScriptRoot
$venv = Join-Path $root '.venv-voice'
$venvPython = Join-Path $venv 'Scripts\python.exe'
$requirements = Join-Path $PSScriptRoot 'requirements.txt'
$models = Join-Path $PSScriptRoot 'models'
$release = 'https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files-v1.0'
$modelFiles = @('voices-v1.0.bin', 'kokoro-v1.0.int8.onnx')

function Stop-Setup([string]$Message) {
    Write-Host "Voice setup failed: $Message" -ForegroundColor Red
    exit 1
}

# "3.13" and the like, or an empty string when the command is missing or does not run.
function Get-PythonVersion([string]$Exe, [string[]]$Before) {
    if (-not (Get-Command $Exe -ErrorAction SilentlyContinue)) { return '' }
    $ErrorActionPreference = 'Continue' # a missing version writes to stderr, which must not end the script
    try {
        $out = & $Exe @Before -c "import sys; print('%d.%d' % sys.version_info[:2])" 2>$null
        if ($LASTEXITCODE -ne 0) { return '' }
        return "$out".Trim()
    } catch {
        return ''
    }
}

try {
    if (-not (Test-Path -LiteralPath $requirements)) { Stop-Setup "$requirements is missing." }

    if (Test-Path -LiteralPath $venvPython) {
        if ((Get-PythonVersion $venvPython @()) -ne '3.13') {
            Stop-Setup "$venv exists but is not a working Python 3.13 venv. Delete that folder and run this again."
        }
        Write-Host "Using the existing venv in $venv"
    } else {
        if ((Get-PythonVersion 'py' @('-3.13')) -eq '3.13') {
            $python = 'py'
            $before = @('-3.13')
        } elseif ((Get-PythonVersion 'python' @()) -eq '3.13') {
            $python = 'python'
            $before = @()
        } else {
            Stop-Setup 'Python 3.13 was not found. Install it (winget install --id Python.Python.3.13 -e), open a new terminal and run this again.'
        }
        Write-Host "Creating the venv in $venv"
        & $python @before -m venv $venv
        if ($LASTEXITCODE -ne 0) { Stop-Setup "the venv could not be created in $venv." }
    }

    Write-Host 'Installing the Python packages (a large download)...'
    & $venvPython -m pip install -r $requirements
    if ($LASTEXITCODE -ne 0) { Stop-Setup 'pip could not install the packages. See the messages above.' }

    New-Item -ItemType Directory -Force -Path $models | Out-Null
    [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
    foreach ($name in $modelFiles) {
        $target = Join-Path $models $name
        if (Test-Path -LiteralPath $target) {
            Write-Host "$name is already there."
            continue
        }
        # Downloaded under another name first, so a broken download is never taken for the model.
        $part = "$target.part"
        Write-Host "Downloading $name..."
        try {
            Invoke-WebRequest -UseBasicParsing -Uri "$release/$name" -OutFile $part
        } catch {
            if (Test-Path -LiteralPath $part) { Remove-Item -LiteralPath $part -Force }
            Stop-Setup "$name could not be downloaded from $release/$name ($($_.Exception.Message))."
        }
        Move-Item -LiteralPath $part -Destination $target -Force
    }
} catch {
    Stop-Setup $_.Exception.Message
}

Write-Host 'Voice setup is done. Close Jarvis and open it again.' -ForegroundColor Green
Write-Host 'The first time you talk to it, the speech-to-text model (about 480 MB) is downloaded once.'
