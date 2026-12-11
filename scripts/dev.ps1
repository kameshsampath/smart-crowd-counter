#Requires -Version 5.1
$ErrorActionPreference = "Stop"

$RepoRoot = Split-Path -Parent $PSScriptRoot
Set-Location $RepoRoot

# 1. Load .env (creating from .env.example if needed). docker compose reads this
# same file, so the launcher and the stack agree on every value.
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

# Each runtime names the same family differently, so the default is set per
# provider below; LM Studio uses its catalog id, Ollama uses a tag.
$AgentModel = if ($env:AGENT_MODEL) { $env:AGENT_MODEL } else { "" }

# 2. Every service runs in Docker; check for it before touching anything else.
if (-not (Get-Command "docker" -ErrorAction SilentlyContinue)) {
    throw "Docker is required: https://docs.docker.com/engine/install/"
}
& docker compose version > $null 2>&1
if ($LASTEXITCODE -ne 0) {
    throw "The Docker Compose v2 plugin is required ('docker compose', not 'docker-compose')."
}

# 3. The vision model runs on the host, not in compose: containers get no GPU on
# macOS and need device reservations elsewhere, and the model has to fit inside
# the Docker VM. Warn rather than fail, so storage and the UI still come up.
$LlmProvider = if ($env:LLM_PROVIDER) { $env:LLM_PROVIDER } else { "lmstudio" }
switch ($LlmProvider) {
    "lmstudio" {
        $LlmUrl = if ($env:LMSTUDIO_BASE_URL) { $env:LMSTUDIO_BASE_URL } else { "http://localhost:1234/v1" }
        $LlmList = "$LlmUrl/models"
        if (-not $AgentModel) { $AgentModel = "qwen/qwen2.5-vl-7b" }
        $LlmHint = "Start LM Studio, load a vision model, then set AGENT_MODEL to the id it lists below."
    }
    "ollama" {
        $LlmUrl = if ($env:OLLAMA_BASE_URL) { $env:OLLAMA_BASE_URL } else { "http://localhost:11434" }
        $LlmList = "$LlmUrl/api/tags"
        if (-not $AgentModel) { $AgentModel = "qwen2.5vl:7b" }
        $LlmHint = "Start Ollama (https://ollama.com/download), then: ollama pull $AgentModel"
    }
    default {
        throw "LLM_PROVIDER must be 'lmstudio' or 'ollama', got '$LlmProvider'."
    }
}

$ErrorActionPreference = "Continue"
$llmReachable = $false
$hasModel = $false
try {
    $listing = Invoke-RestMethod -Uri $LlmList -TimeoutSec 3
    $llmReachable = $true
    if ($LlmProvider -eq "lmstudio") {
        $ids = @($listing.data | ForEach-Object { $_.id })
    } else {
        $ids = @($listing.models | ForEach-Object { $_.name })
    }
    $hasModel = ($ids -join "`n") -match [regex]::Escape($AgentModel)
} catch {
    $llmReachable = $false
}
$ErrorActionPreference = "Stop"

if ($hasModel) {
    Write-Host "[dev] $LlmProvider at $LlmUrl has $AgentModel" -ForegroundColor Cyan
} else {
    if ($llmReachable) {
        Write-Warning "$LlmProvider at $LlmUrl has no model '$AgentModel'."
        # LM Studio reports its own folder names, which need not match the catalog id.
        if ($ids.Count) { Write-Warning "  It reports: $($ids -join ', ')" }
    } else {
        Write-Warning "$LlmProvider is not reachable at $LlmUrl."
    }
    Write-Warning "  $LlmHint"
    Write-Warning "  Analysis fails until then; the rest of the stack still runs."
}

# 4. Bring up the rest. compose waits for the RustFS healthcheck and for
# storage-init to create the buckets before starting the agent and the web app.
Write-Host "[dev] Starting the stack: web http://localhost:3000, agent :8000, RustFS :9000 (console :9001)" -ForegroundColor Green
Write-Host "[dev] Ctrl+C stops the containers; data stays in the rustfs-data volume."
& docker compose up --build
$status = $LASTEXITCODE

# 130 is Ctrl+C, the normal way to stop this launcher.
if ($status -ne 0 -and $status -ne 130) {
    throw "'docker compose up' failed with exit code $status; see the container logs above."
}

Write-Host ""
Write-Host "[dev] Containers stopped. 'docker compose down' removes them; both volumes stay." -ForegroundColor Yellow
Write-Host "[dev] Scoped storage user: 'mise run storage-iam', then set S3_APP_USER/S3_APP_SECRET." -ForegroundColor Yellow
