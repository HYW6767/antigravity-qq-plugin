param(
  [string]$SourceDir = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path,
  [string]$TargetDir = (Join-Path $env:USERPROFILE ".gemini\config\plugins\qq-bridge")
)

$ErrorActionPreference = "Stop"

Write-Host "Installing Antigravity QQ Bridge plugin..." -ForegroundColor Cyan
Write-Host "  Source: $SourceDir"
Write-Host "  Target: $TargetDir"

New-Item -ItemType Directory -Force -Path $TargetDir | Out-Null

$itemsToCopy = @(
  "plugin.json",
  "package.json",
  "mcp_config.json",
  "config.example.json",
  "README.md",
  "CHANGELOG.md",
  "assets",
  "src",
  "dist",
  "rules",
  "skills",
  "sidecars"
)

# Remove legacy hooks.json if present from an earlier version
$legacyHooks = Join-Path $TargetDir "hooks.json"
if (Test-Path $legacyHooks) {
  Remove-Item -Force $legacyHooks
}

foreach ($item in $itemsToCopy) {
  $srcPath = Join-Path $SourceDir $item
  $dstPath = Join-Path $TargetDir $item
  if (Test-Path $srcPath) {
    if (Test-Path $srcPath -PathType Container) {
      # Copy files in-place so running sidecar CWD locks on Windows do not block upgrades
      New-Item -ItemType Directory -Force -Path $dstPath | Out-Null
      Get-ChildItem -Path $srcPath -Recurse -File | ForEach-Object {
        $rel = $_.FullName.Substring($srcPath.Length).TrimStart('\', '/')
        $targetFile = Join-Path $dstPath $rel
        New-Item -ItemType Directory -Force -Path (Split-Path $targetFile -Parent) | Out-Null
        Copy-Item -Force $_.FullName $targetFile
      }
    } else {
      Copy-Item -Force $srcPath $dstPath
    }
  }
}

# Keep copied mcp_config.json (UTF-8 without BOM, using ${PLUGIN_ROOT}/src/mcp-server.mjs)

# Copy config.json if it exists in source and does not yet exist in target
$srcCfg = Join-Path $SourceDir "config.json"
$dstCfg = Join-Path $TargetDir "config.json"
if ((Test-Path $srcCfg) -and -not (Test-Path $dstCfg)) {
  Copy-Item $srcCfg $dstCfg
}

Write-Host ""
Write-Host "Done! Plugin installed to $TargetDir" -ForegroundColor Green
Write-Host "Next steps:"
Write-Host "  1. Copy config.example.json to $env:USERPROFILE\.gemini\antigravity\sidecar_data\qq-bridge\config.json"
Write-Host "     (or $TargetDir\config.json) and fill in appId, clientSecret, and allowedOpenIds."
Write-Host "  2. Enable/reload the plugin in Antigravity Customizations."
