# Print play.md whenever it changes (polls every 2s, Ctrl+C to exit):
#   powershell -NoProfile -File src\tools\watch-play.ps1

$path = Join-Path $env:USERPROFILE 'Documents\notes-markdown\projects\egpt\play.md'
$last = $null
while ($true) {
  $now = $null
  try { $now = Get-Content $path -Raw -ErrorAction Stop } catch {}
  if ($null -ne $now -and $now -ne $last) {
    Clear-Host
    Write-Host "=== play.md @ $(Get-Date -Format 'HH:mm:ss') ===" -ForegroundColor Cyan
    Write-Host ""
    Write-Host $now
    $last = $now
  }
  Start-Sleep -Seconds 2
}
