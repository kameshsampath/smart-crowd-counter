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

$AgentModel = if ($env:AGENT_MODEL) { $env:AGENT_MODEL } else { "qwen2.5vl:7b" }

# 2. Every service runs in Docker; check for it before touching anything else.
if (-not (Get-Command "docker" -ErrorAction SilentlyContinue)) {
    throw "Docker is required: https://docs.docker.com/engine/install/"
}
& docker compose version > $null 2>&1
if ($LASTEXITCODE -ne 0) {
    throw "The Docker Compose v2 plugin is required ('docker compose', not 'docker-compose')."
}

# 3. Start Ollama alone so the vision model can be pulled before the agent needs
# it. The model lives in the ollama-models volume, not in the image.
& docker compose up -d ollama
if ($LASTEXITCODE -ne 0) { throw "Failed to start the ollama container." }

$ErrorActionPreference = "Continue"
$listing = & docker compose exec -T ollama ollama list 2>$null
if ($LASTEXITCODE -ne 0) { throw "Failed to list the models in the ollama container." }
$ErrorActionPreference = "Stop"

$pulled = $listing |
    Where-Object { $_ -match "\S" } |
    Select-Object -Skip 1 |
    ForEach-Object { ($_ -split "\s+")[0] }
if ($pulled -contains $AgentModel) {
    Write-Host "[dev] Model $AgentModel already pulled" -ForegroundColor Cyan
} else {
    Write-Host "[dev] Pulling $AgentModel into the ollama container (several GB, first run only)..." -ForegroundColor Cyan
    & docker compose exec -T ollama ollama pull $AgentModel
    if ($LASTEXITCODE -ne 0) { throw "Failed to pull $AgentModel." }
}

# 4. Bring up the rest. compose waits for the RustFS healthcheck and for
# storage-init to create the buckets before starting the agent and the web app.
Write-Host "[dev] Starting the stack: web http://localhost:3000, agent :8000, RustFS :9000 (console :9001)" -ForegroundColor Green
Write-Host "[dev] Ctrl+C stops the containers; data stays in the rustfs-data and ollama-models volumes."
& docker compose up --build
$status = $LASTEXITCODE

# 130 is Ctrl+C, the normal way to stop this launcher.
if ($status -ne 0 -and $status -ne 130) {
    throw "'docker compose up' failed with exit code $status; see the container logs above."
}

Write-Host ""
Write-Host "[dev] Containers stopped. 'docker compose down' removes them; both volumes stay." -ForegroundColor Yellow
Write-Host "[dev] Scoped storage user: 'mise run storage-iam', then set S3_APP_USER/S3_APP_SECRET." -ForegroundColor Yellow
