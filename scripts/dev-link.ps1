param(
  [ValidateSet('link', 'unlink')]
  [string]$Action = 'link',
  [string]$Profile = 'desktop'
)

$ErrorActionPreference = 'Stop'

$RepoRoot = Split-Path -Parent $PSScriptRoot
$ProfileDir = Join-Path $env:USERPROFILE ".dsh\profiles\$Profile"
$PkgJsonPath = Join-Path $ProfileDir "package.json"
$TargetLink = Join-Path $ProfileDir "node_modules\dsh-conversation-cleaner"
$PluginName = "dsh-conversation-cleaner"

if (-not (Test-Path $PkgJsonPath)) {
  throw "Profile package.json not found: $PkgJsonPath"
}

$pkg = Get-Content -Raw -Encoding UTF8 $PkgJsonPath | ConvertFrom-Json
$bundles = @($pkg.dsh.profile.bundles)

$utf8NoBom = [System.Text.UTF8Encoding]::new($false)

if ($Action -eq 'link') {
  if (-not (Test-Path (Join-Path $RepoRoot "lib\index.js"))) {
    throw "Missing lib/index.js. Run 'npm run build' first."
  }
  if (Test-Path $TargetLink) {
    Remove-Item $TargetLink -Force -Recurse
  }
  New-Item -ItemType Junction -Path $TargetLink -Target $RepoRoot | Out-Null

  if ($bundles -notcontains $PluginName) {
    $pkg.dsh.profile.bundles = @($bundles + $PluginName)
    [System.IO.File]::WriteAllText($PkgJsonPath, ($pkg | ConvertTo-Json -Depth 10) + "`n", $utf8NoBom)
  }
  Write-Host "Linked '$PluginName' into profile '$Profile'. Restart DeepSeek Harness to load it."
} else {
  if (Test-Path $TargetLink) {
    (Get-Item $TargetLink).Delete()
  }
  $pkg.dsh.profile.bundles = @($bundles | Where-Object { $_ -ne $PluginName })
  [System.IO.File]::WriteAllText($PkgJsonPath, ($pkg | ConvertTo-Json -Depth 10) + "`n", $utf8NoBom)
  Write-Host "Unlinked '$PluginName' from profile '$Profile'. Restart DeepSeek Harness to restore."
}
