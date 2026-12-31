# Minimal static file server for the dashboard. Reachable from this computer only.
param([switch]$NoBrowser)
$ErrorActionPreference = 'Stop'
$root = [IO.Path]::GetFullPath($PSScriptRoot)
$types = @{
  '.html' = 'text/html; charset=utf-8'; '.css' = 'text/css; charset=utf-8'
  '.js' = 'text/javascript; charset=utf-8'; '.json' = 'application/json; charset=utf-8'
  '.svg' = 'image/svg+xml'; '.png' = 'image/png'
}
$listener = $null
foreach ($port in 8146..8155) {
  $try = New-Object System.Net.HttpListener
  $try.Prefixes.Add("http://localhost:$port/")
  try { $try.Start(); $listener = $try; break } catch { $try.Close() }
}
if (-not $listener) { Write-Host 'Could not start: ports 8146 to 8155 are all in use.'; exit 1 }
$url = "http://localhost:$port/"
Write-Host "Interactive DDR is running at $url"
Write-Host 'Keep this window open while you use it. Close it to stop.'
if (-not $NoBrowser) { Start-Process $url }

while ($listener.IsListening) {
  $ctx = $listener.GetContext()
  $res = $ctx.Response
  try {
    $rel = [Uri]::UnescapeDataString($ctx.Request.Url.AbsolutePath).TrimStart('/')
    if ($rel -eq '') { $rel = 'index.html' }
    $file = [IO.Path]::GetFullPath([IO.Path]::Combine($root, $rel))
    $type = $types[[IO.Path]::GetExtension($file).ToLower()]
    $inside = $file.StartsWith($root.TrimEnd('\', '/') + [IO.Path]::DirectorySeparatorChar)
    if ($inside -and $type -and (Test-Path -LiteralPath $file -PathType Leaf)) {
      $bytes = [IO.File]::ReadAllBytes($file)
      $res.ContentType = $type
      $res.Headers.Add('Cache-Control', 'no-cache')
      $res.ContentLength64 = $bytes.Length
      $res.OutputStream.Write($bytes, 0, $bytes.Length)
    } else { $res.StatusCode = 404 }
  } catch { Write-Host $_.Exception.Message }
  finally { try { $res.Close() } catch { } }
}
