# Start Ollama (als die niet draait) en de app, en opent de browser. Ctrl+C stopt de app.
function Test-Port($p) { $c = New-Object Net.Sockets.TcpClient; try { $c.Connect('127.0.0.1', $p); $true } catch { $false } finally { $c.Dispose() } }
$ollama = $null
if (-not (Test-Port 11434)) {
  $ollama = Start-Process ollama -ArgumentList 'serve' -WindowStyle Hidden -PassThru
  for ($i = 0; $i -lt 30 -and -not (Test-Port 11434); $i++) { Start-Sleep -Milliseconds 500 }
}
# Achtergebleven modelprocessen van een eerder gestopte Ollama houden videogeheugen bezet: opruimen.
foreach ($w in Get-CimInstance Win32_Process -Filter "Name='llama-server.exe'") {
  $ouder = Get-Process -Id $w.ParentProcessId -ErrorAction SilentlyContinue
  if ($w.ExecutablePath -like '*\Ollama\lib\ollama\*' -and (-not $ouder -or $ouder.Name -ne 'ollama')) { Stop-Process -Id $w.ProcessId -Force -ErrorAction SilentlyContinue }
}
try {
  if (Test-Port 4242) { Start-Process 'http://127.0.0.1:4242'; Write-Host 'De app draait al.'; return }
  if (-not $env:GEEN_BROWSER) { Start-Job { Start-Sleep 2; Start-Process 'http://127.0.0.1:4242' } | Out-Null }
  node (Join-Path $PSScriptRoot 'server.mjs')
} finally { if ($ollama) { taskkill /PID $ollama.Id /T /F 2>$null | Out-Null } }
