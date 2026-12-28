<#
.SYNOPSIS
  Auditable Cloud Run deployment script for ClearReport.

.DESCRIPTION
  Verifies active gcloud authentication, runs local test/build checks (unless -SkipChecks
  is specified), deploys ClearReport from source to Cloud Run in asia-south1 with near-zero
  idle cost (--min-instances=0, --max-instances=2, --cpu=1, --memory=512Mi, --cpu-throttling)
  and the Gemini API key mounted at runtime from Secret Manager (never stored in .env or
  image layers), verifies /api/health, prunes older Artifact Registry source-deploy digests
  beyond the latest 2, and prints the live service URL.

  NOTE: Public unauthenticated access (--allow-unauthenticated) is enabled intentionally
  ONLY on this public web application service.
#>
[CmdletBinding()]
param(
  [string]$ProjectId = "clearreport-717f3",
  [string]$Region = "asia-south1",
  [string]$ServiceName = "clearreport",
  [string]$SecretName = "gemini-api-key",
  [string]$ModelMain = "gemini-4-hydrogen",
  [string]$ModelFallback = "gemini-3.5-flash-lite",
  [switch]$SkipChecks
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

function Resolve-GcloudPath {
  $cmd = Get-Command gcloud.cmd -ErrorAction SilentlyContinue
  if ($cmd -and $cmd.Source -and (Test-Path -LiteralPath $cmd.Source)) {
    return $cmd.Source
  }

  $standardPaths = @(
    "$env:LOCALAPPDATA\Google\Cloud SDK\google-cloud-sdk\bin\gcloud.cmd",
    "$env:ProgramFiles\Google\Cloud SDK\google-cloud-sdk\bin\gcloud.cmd",
    "${env:ProgramFiles(x86)}\Google\Cloud SDK\google-cloud-sdk\bin\gcloud.cmd"
  )
  foreach ($candidate in $standardPaths) {
    if ($candidate -and (Test-Path -LiteralPath $candidate)) {
      return $candidate
    }
  }

  throw "Google Cloud CLI (gcloud.cmd) was not found in PATH or standard Windows Cloud SDK locations. Install via: winget install --id Google.CloudSDK --exact"
}

$repoRoot = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot "..")).Path
$gcloud = Resolve-GcloudPath
$npmCmd = (Get-Command npm.cmd -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Source -First 1)
if (-not $npmCmd) {
  $npmCmd = "npm"
}

Write-Host "==> Using gcloud: $gcloud" -ForegroundColor Cyan
$knownAccounts = @(& $gcloud auth list --limit=5 "--format=value(account)" --quiet | Where-Object { $_ -and $_.Trim() })
$activeAccounts = @()
if ($LASTEXITCODE -eq 0 -and $knownAccounts.Count -gt 0) {
  $activeAccounts = @(& $gcloud auth list "--filter=status:ACTIVE" "--format=value(account)" --quiet | Where-Object { $_ -and $_.Trim() })
}
if ($LASTEXITCODE -ne 0 -or $activeAccounts.Count -eq 0) {
  throw "No active Google Cloud account is signed in. Run 'gcloud auth login' in an interactive terminal before deploying."
}
Write-Host "==> Active gcloud account: $($activeAccounts[0].Trim())" -ForegroundColor Cyan

Push-Location -LiteralPath $repoRoot
try {
  if (-not $SkipChecks) {
    Write-Host "==> Running pre-deploy checks (npm test, npm run build, npm run build:server)..." -ForegroundColor Cyan

    & $npmCmd test
    if ($LASTEXITCODE -ne 0) {
      throw "Pre-deploy check failed: npm test exited with code $LASTEXITCODE."
    }

    & $npmCmd run build
    if ($LASTEXITCODE -ne 0) {
      throw "Pre-deploy check failed: npm run build exited with code $LASTEXITCODE."
    }

    & $npmCmd run build:server
    if ($LASTEXITCODE -ne 0) {
      throw "Pre-deploy check failed: npm run build:server exited with code $LASTEXITCODE."
    }
  } else {
    Write-Host "==> Skipping local checks (-SkipChecks specified)." -ForegroundColor Yellow
  }

  $envVars = "NODE_ENV=production,CLOUD_RUN_REGION=${Region},MODEL_MAIN=${ModelMain},MODEL_FALLBACK=${ModelFallback}"
  $secretSpec = "GEMINI_API_KEY=${SecretName}:latest"

  Write-Host "==> Deploying '$ServiceName' to Cloud Run (project: $ProjectId, region: $Region)..." -ForegroundColor Cyan
  # Gen 2 minimum memory for 1 vCPU (preserving 80 concurrent requests/instance) is 512Mi;
  # --min-instances=0 and --cpu-throttling ensure $0 idle cost under request-based billing.
  # Public access (--allow-unauthenticated) is intentionally scoped ONLY to this user-facing web app service.
  & $gcloud run deploy $ServiceName `
    --source . `
    "--project=$ProjectId" `
    "--region=$Region" `
    --port=8080 `
    --timeout=60s `
    --cpu=1 `
    --memory=512Mi `
    --min-instances=0 `
    --max-instances=2 `
    --cpu-throttling `
    "--set-secrets=$secretSpec" `
    "--set-env-vars=$envVars" `
    --allow-unauthenticated `
    --quiet
  if ($LASTEXITCODE -ne 0) {
    throw "gcloud run deploy failed with exit code $LASTEXITCODE."
  }

  Write-Host "==> Querying deployed Cloud Run service URL..." -ForegroundColor Cyan
  $urlLines = @(& $gcloud run services describe $ServiceName `
    "--project=$ProjectId" `
    "--region=$Region" `
    "--format=value(status.url)" `
    --quiet | Where-Object { $_ -and $_.Trim() })
  if ($LASTEXITCODE -ne 0 -or $urlLines.Count -eq 0) {
    throw "Failed to retrieve deployed service URL via gcloud run services describe."
  }

  $url = $urlLines[0].Trim().TrimEnd("/")
  Write-Host "==> Setting APP_ORIGIN=$url on Cloud Run service..." -ForegroundColor Cyan
  & $gcloud run services update $ServiceName `
    "--project=$ProjectId" `
    "--region=$Region" `
    "--update-env-vars=APP_ORIGIN=$url" `
    --quiet
  if ($LASTEXITCODE -ne 0) {
    throw "Failed to update APP_ORIGIN on Cloud Run service (exit code $LASTEXITCODE)."
  }

  $healthUrl = "$url/api/health"

  Write-Host "==> Checking service health at $healthUrl ..." -ForegroundColor Cyan
  [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
  $health = Invoke-RestMethod -Uri $healthUrl -Method Get -TimeoutSec 30
  if (-not $health -or $health.ok -ne $true) {
    throw "Health check failed at ${healthUrl}: unexpected payload."
  }
  Write-Host "==> Health check passed (status=$($health.status), region=$($health.region))." -ForegroundColor Green

  $imageRepoPath = "${Region}-docker.pkg.dev/${ProjectId}/cloud-run-source-deploy/${ServiceName}"
  Write-Host "==> Checking Artifact Registry digests in $imageRepoPath (keeping latest 2)..." -ForegroundColor Cyan
  $rawJson = (& $gcloud artifacts docker images list $imageRepoPath `
    "--project=$ProjectId" `
    "--sort-by=~updateTime" `
    "--format=json" `
    --quiet) -join "`n"
  if ($LASTEXITCODE -eq 0 -and -not [string]::IsNullOrWhiteSpace($rawJson)) {
    $parsedImages = @($rawJson | ConvertFrom-Json | Where-Object { $_ -and $_.version })
    if ($parsedImages.Count -gt 2) {
      $toDelete = @($parsedImages | Select-Object -Skip 2)
      foreach ($img in $toDelete) {
        $digestTarget = "${imageRepoPath}@$($img.version)"
        Write-Host "    Deleting old image digest: $digestTarget" -ForegroundColor Yellow
        & $gcloud artifacts docker images delete $digestTarget `
          "--project=$ProjectId" `
          --delete-tags `
          --quiet
        if ($LASTEXITCODE -ne 0) {
          Write-Warning "Failed to delete old digest $digestTarget (exit code $LASTEXITCODE)."
        }
      }
      Write-Host "==> Artifact Registry cleanup complete: kept 2 newest digests, deleted $($toDelete.Count) older digest(s)." -ForegroundColor Green
    } else {
      Write-Host "==> Artifact Registry has $($parsedImages.Count) digest(s) (<= 2; nothing to prune)." -ForegroundColor Green
    }
  } else {
    Write-Warning "Could not list Artifact Registry digests at $imageRepoPath (exit code $LASTEXITCODE); skipping cleanup."
  }

  Write-Host "Live URL: $url" -ForegroundColor Green
} finally {
  Pop-Location
}
