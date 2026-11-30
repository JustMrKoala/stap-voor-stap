# Start Ollama (als die niet draait), de tussenlaag en opencode in de huidige map.
# Gebruik:  & "pad\naar\start.ps1" [model]
param([string]$Model = 'qwen3:4b')
function Test-Port($p) { $c = New-Object Net.Sockets.TcpClient; try { $c.Connect('127.0.0.1', $p); $true } catch { $false } finally { $c.Dispose() } }
$ollama = $null; $proxy = $null
if (-not (Test-Port 11434)) { $ollama = Start-Process ollama -ArgumentList 'serve' -WindowStyle Hidden -PassThru }
if (-not (Test-Port 4141)) { $proxy = Start-Process node -ArgumentList ('"' + (Join-Path $PSScriptRoot 'proxy.mjs') + '"') -WindowStyle Hidden -PassThru }
for ($i = 0; $i -lt 30 -and -not ((Test-Port 11434) -and (Test-Port 4141)); $i++) { Start-Sleep -Milliseconds 500 }
$cfg = @{
  provider = @{ klein = @{ npm = '@ai-sdk/openai-compatible'; name = 'Lokaal via tussenlaag'
      options = @{ baseURL = 'http://127.0.0.1:4141/v1' }
      models = @{ $Model = @{ tool_call = $true; limit = @{ context = 32000; output = 4000 } } } } }
  model = "klein/$Model"; small_model = "klein/$Model"
  permission = @{ edit = 'ask'; bash = 'ask' }
}
$file = Join-Path $env:TEMP 'opencode-klein.json'
[IO.File]::WriteAllText($file, ($cfg | ConvertTo-Json -Depth 8))
$old = $env:OPENCODE_CONFIG; $env:OPENCODE_CONFIG = $file
try { opencode -m "klein/$Model" } finally {
  $env:OPENCODE_CONFIG = $old
  if ($proxy) { Stop-Process -Id $proxy.Id -ErrorAction SilentlyContinue }
  if ($ollama) { taskkill /PID $ollama.Id /T /F 2>$null | Out-Null }
}
