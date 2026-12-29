$ErrorActionPreference = 'Stop'
Set-Location -LiteralPath $PSScriptRoot
$pelicanPython = Join-Path $PSScriptRoot '.venv\Scripts\python.exe'
if (-not (Test-Path -LiteralPath $pelicanPython)) {
    $pelicanPython = (Get-Command python -ErrorAction Stop).Source
}
$env:PELICAN_OPEN_BROWSER = '1'
& $pelicanPython (Join-Path $PSScriptRoot 'app\server.py')
