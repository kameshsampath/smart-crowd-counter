#Requires -Version 5.1
$ErrorActionPreference = "Stop"

$RepoRoot = Split-Path -Parent $PSScriptRoot
Set-Location $RepoRoot

# 1. Defaults come from .env.example, the file the README tells users to copy to
# .env for overrides. docker compose reads .env itself, so the launcher and the
# stack agree on every value, and no default is written twice.
function Read-EnvFile([string] $Path) {
    $values = @{}
    if (-not (Test-Path $Path)) { return $values }
    foreach ($line in Get-Content $Path) {
        $line = $line.Trim()
        if ($line -and -not $line.StartsWith("#") -and $line.Contains("=")) {
            $parts = $line -split "=", 2
            $values[$parts[0].Trim()] = $parts[1].Trim()
        }
    }
    return $values
}

$fileEnv = Read-EnvFile ".env.example"
$overrides = Read-EnvFile ".env"
foreach ($key in $overrides.Keys) { $fileEnv[$key] = $overrides[$key] }
foreach ($key in $fileEnv.Keys) {
    # An explicit environment variable in the calling shell wins over both files.
    if (-not [Environment]::GetEnvironmentVariable($key, "Process")) {
        [Environment]::SetEnvironmentVariable($key, $fileEnv[$key], "Process")
    }
}

# Each runtime names the same family differently, so .env.example carries one
# model id per provider and the value is left as it is found here.
$AgentModel = $env:AGENT_MODEL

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
$LlmProvider = $env:LLM_PROVIDER
switch ($LlmProvider) {
    "ollama" {
        $LlmUrl = $env:OLLAMA_BASE_URL
        $LlmList = "$LlmUrl/api/tags"
        $LlmHint = "Start Ollama (https://ollama.com/download), then: ollama pull $AgentModel"
    }
    "lmstudio" {
        $LlmUrl = $env:LMSTUDIO_BASE_URL
        $LlmList = "$LlmUrl/models"
        $LlmHint = "Start LM Studio, load a vision model, then set AGENT_MODEL to the id it lists below."
    }
    default {
        throw "LLM_PROVIDER must be 'ollama' or 'lmstudio'; .env.example holds the defaults, got '$LlmProvider'."
    }
}

if (-not $LlmUrl) {
    throw "The $LlmProvider base URL is empty; .env.example sets OLLAMA_BASE_URL and LMSTUDIO_BASE_URL."
}
if (-not $AgentModel) {
    throw "AGENT_MODEL is empty; .env.example sets the model id for each provider."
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
