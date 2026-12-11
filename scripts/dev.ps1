#Requires -Version 5.1
$ErrorActionPreference = "Stop"

$RepoRoot = Split-Path -Parent $PSScriptRoot
Set-Location $RepoRoot

# Pinned to the image tag in docker-compose.yml and mise.toml.
$RustFsVersion = "1.0.7"

# This launcher owns the local stack, so the endpoint is fixed: anything else
# (health probe, AWS CLI, the IAM task) would talk to a different store.
$S3Endpoint = "localhost:9000"
$S3Url = "http://$S3Endpoint"

# 1. Load .env (creating from .env.example if needed)
if (-not (Test-Path ".env")) {
    Copy-Item ".env.example" ".env"
    Write-Host "[dev] Created .env from .env.example" -ForegroundColor Cyan
}
Get-Content ".env" | ForEach-Object {
    $line = $_.Trim()
    if ($line -and -not $line.StartsWith("#") -and $line.Contains("=")) {
        $parts = $line -split "=", 2
        $key = $parts[0].Trim()
        $val = $parts[1].Trim()
        if (-not [Environment]::GetEnvironmentVariable($key, "Process")) {
            [Environment]::SetEnvironmentVariable($key, $val, "Process")
        }
    }
}

# RUSTFS_ACCESS_KEY is what mise.toml [env] and the server itself read; S3_* is
# the app's name for the same pair. Keep them aligned so the IAM task signs with
# the credentials this server was started with.
$RootUser = if ($env:RUSTFS_ACCESS_KEY) { $env:RUSTFS_ACCESS_KEY }
            elseif ($env:S3_ACCESS_KEY)   { $env:S3_ACCESS_KEY }
            else                          { "rustfsadmin" }
$RootPassword = if ($env:RUSTFS_SECRET_KEY) { $env:RUSTFS_SECRET_KEY }
                elseif ($env:S3_SECRET_KEY) { $env:S3_SECRET_KEY }
                else                        { "rustfsadmin" }
$AppUser       = if ($env:S3_APP_USER)       { $env:S3_APP_USER }       else { "crowd-counter" }
$AppSecret     = if ($env:S3_APP_SECRET)     { $env:S3_APP_SECRET }     else { "crowd-counter-dev-secret" }
$PhotosBucket  = if ($env:S3_PHOTOS_BUCKET)  { $env:S3_PHOTOS_BUCKET }  else { "snaps" }
$ResultsBucket = if ($env:S3_RESULTS_BUCKET) { $env:S3_RESULTS_BUCKET } else { "analysis" }
$AgentModel    = if ($env:AGENT_MODEL)       { $env:AGENT_MODEL }       else { "qwen2.5vl:7b" }
$OllamaUrl     = if ($env:OLLAMA_BASE_URL)   { $env:OLLAMA_BASE_URL }   else { "http://localhost:11434" }

# 2. Ensure rustfs.exe is available (Apache-2.0, no license file)
$BinDir = Join-Path $RepoRoot ".bin"
New-Item -ItemType Directory -Force -Path $BinDir | Out-Null

$RustFsExe = Join-Path $BinDir "rustfs.exe"
if (-not (Test-Path $RustFsExe)) {
    $Asset = "rustfs-windows-x86_64-v$RustFsVersion.zip"
    $Zip = Join-Path $BinDir "rustfs.zip"
    Write-Host "[dev] Downloading RustFS $RustFsVersion ($Asset)..." -ForegroundColor Cyan
    Invoke-WebRequest -Uri "https://github.com/rustfs/rustfs/releases/download/$RustFsVersion/$Asset" -OutFile $Zip
    Expand-Archive -Path $Zip -DestinationPath $BinDir -Force
    Remove-Item $Zip -Force
}

$RustFsProc = $null
$AgentProc = $null

try {
    # 3. Start RustFS
    $env:RUSTFS_ACCESS_KEY = $RootUser
    $env:RUSTFS_SECRET_KEY = $RootPassword
    $env:RUSTFS_VOLUMES = Join-Path $RepoRoot ".rustfs-data"
    $env:RUSTFS_ADDRESS = ":9000"
    $env:RUSTFS_CONSOLE_ENABLE = "true"
    $env:RUSTFS_CONSOLE_ADDRESS = ":9001"
    Write-Host "[dev] Starting RustFS on :9000 (console :9001)..." -ForegroundColor Cyan
    $RustFsProc = Start-Process -FilePath $RustFsExe -PassThru -NoNewWindow

    # 4. Wait for readiness. /health/ready returns 503 until storage is usable.
    $ErrorActionPreference = "Continue"
    $ready = $false
    for ($i = 0; $i -lt 60; $i++) {
        try {
            Invoke-WebRequest -Uri "$S3Url/health/ready" -UseBasicParsing -TimeoutSec 5 | Out-Null
            $ready = $true
            break
        } catch {
            if ($RustFsProc.HasExited) { throw "RustFS exited during startup. Is :9000 already taken (a storage container?)?" }
            Start-Sleep -Seconds 1
        }
    }
    if (-not $ready) { throw "RustFS did not report ready at $S3Url/health/ready after 60 seconds." }

    # 5. Create the buckets with the AWS CLI. RustFS needs path-style addressing
    # and the flexible checksums turned off, exactly as storage-init does.
    if (-not (Get-Command "aws" -ErrorAction SilentlyContinue)) {
        throw "The AWS CLI is required to create buckets: 'mise install awscli'."
    }
    # A profile inherited from the user's shell wins over these variables and may
    # not exist, while pointing the CLI at real AWS if it does.
    $env:AWS_PROFILE = $null
    $env:AWS_DEFAULT_PROFILE = $null
    $env:AWS_ACCESS_KEY_ID = $RootUser
    $env:AWS_SECRET_ACCESS_KEY = $RootPassword
    $env:AWS_ENDPOINT_URL = $S3Url
    $env:AWS_REGION = "us-east-1"
    $env:AWS_DEFAULT_REGION = "us-east-1"
    $env:AWS_EC2_METADATA_DISABLED = "true"
    $env:AWS_REQUEST_CHECKSUM_CALCULATION = "when_required"
    $env:AWS_RESPONSE_CHECKSUM_VALIDATION = "when_required"

    foreach ($bucket in @($PhotosBucket, $ResultsBucket)) {
        & aws s3api head-bucket --bucket $bucket > $null 2>&1
        if ($LASTEXITCODE -eq 0) {
            Write-Host "[dev] Bucket $bucket already exists" -ForegroundColor Cyan
        } else {
            & aws s3api create-bucket --bucket $bucket > $null
            if ($LASTEXITCODE -ne 0) { throw "Failed to create bucket $bucket." }
            Write-Host "[dev] Created bucket $bucket" -ForegroundColor Cyan
        }
    }

    # 6. Scoped service user. RustFS IAM lives on its own admin API, which the AWS
    # CLI cannot reach, so this delegates to the single shared implementation.
    # That task reads RUSTFS_ACCESS_KEY / RUSTFS_SECRET_KEY from mise.toml [env],
    # which is why this script uses the same names above.
    $appUserReady = $false
    if (Get-Command "mise" -ErrorAction SilentlyContinue) {
        Write-Host "[dev] Provisioning the scoped service user ($AppUser) via 'mise run storage-iam'..." -ForegroundColor Cyan
        & mise run storage-iam
        if ($LASTEXITCODE -eq 0) {
            $appUserReady = $true
        } else {
            Write-Warning "'mise run storage-iam' failed; falling back to root credentials."
        }
    } else {
        Write-Warning "mise not found: run 'mise run storage-iam' to create $AppUser."
    }

    # 7. Low-RAM Ollama defaults & S3 settings for both agent and web app
    if (-not $env:OLLAMA_MAX_LOADED_MODELS) { $env:OLLAMA_MAX_LOADED_MODELS = "1" }
    if (-not $env:OLLAMA_KEEP_ALIVE)        { $env:OLLAMA_KEEP_ALIVE = "2m" }
    $env:OLLAMA_BASE_URL = $OllamaUrl
    $env:OLLAMA_API_BASE = $OllamaUrl
    $env:AGENT_MODEL = $AgentModel
    $env:S3_ENDPOINT = $S3Endpoint
    $env:S3_USE_TLS = "false"
    if ($appUserReady) {
        $env:S3_ACCESS_KEY = $AppUser
        $env:S3_SECRET_KEY = $AppSecret
    } else {
        $env:S3_ACCESS_KEY = $RootUser
        $env:S3_SECRET_KEY = $RootPassword
        Write-Warning "Using the root storage credentials for the agent and web app."
    }

    # 8. Sync and start the Google ADK agent
    $AgentDir = Join-Path $RepoRoot "agent"
    Write-Host "[dev] Syncing and starting Google ADK agent ($AgentModel) on :8000..." -ForegroundColor Cyan
    Push-Location $AgentDir
    try {
        uv sync
        if ($LASTEXITCODE -ne 0) { throw "uv sync failed." }
    } finally {
        Pop-Location
    }
    $AgentProc = Start-Process -FilePath "uv" -ArgumentList @("run", "smart-crowd-counter-agent") -WorkingDirectory $AgentDir -PassThru -NoNewWindow

    # 9. Start Next.js web app
    if (-not (Test-Path "node_modules")) {
        Write-Host "[dev] Installing npm dependencies..." -ForegroundColor Cyan
        npm.cmd ci
    }
    Write-Host "[dev] Starting Next.js on http://localhost:3000 (Ctrl+C to stop all services)..." -ForegroundColor Green
    npm.cmd run dev
} finally {
    Write-Host "`n[dev] Stopping background services..." -ForegroundColor Yellow
    if ($AgentProc -and -not $AgentProc.HasExited) { Stop-Process -Id $AgentProc.Id -Force -ErrorAction SilentlyContinue }
    if ($RustFsProc -and -not $RustFsProc.HasExited) { Stop-Process -Id $RustFsProc.Id -Force -ErrorAction SilentlyContinue }
}
