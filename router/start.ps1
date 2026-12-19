param([ValidateRange(1025,65535)][int]$Port = 38766)

$ErrorActionPreference = 'Stop'
$desktop = Join-Path $PSScriptRoot 'desktop'
$exe = Join-Path $desktop 'bin\Release\net8.0-windows\ModTrace.exe'
$null = Get-Command node -ErrorAction Stop
$stamp = Join-Path $desktop 'bin\Release\net8.0-windows\.built'
$inputs = Get-ChildItem -Path "$desktop\*.cs", "$desktop\*.csproj", "$PSScriptRoot\ui\*", "$PSScriptRoot\frontend\*", "$PSScriptRoot\*.sql", "$PSScriptRoot\..\package-lock.json"
if (!(Test-Path -LiteralPath $exe) -or !(Test-Path -LiteralPath $stamp) -or ($inputs | Where-Object { $_.LastWriteTime -gt (Get-Item -LiteralPath $stamp).LastWriteTime })) {
  if (!(Test-Path "$PSScriptRoot\..\node_modules\.bin\vue-tsc.cmd")) {
    npm.cmd ci --prefix "$PSScriptRoot\.." --ignore-scripts
    if ($LASTEXITCODE) { throw 'Frontend install failed.' }
  }
  dotnet build "$desktop\ModTrace.csproj" -c Release
  if ($LASTEXITCODE) { throw 'ModTrace build failed.' }
  New-Item -Path $stamp -ItemType File -Force | Out-Null
}
$start = New-Object System.Diagnostics.ProcessStartInfo
$start.FileName = $exe
$start.UseShellExecute = $false
$start.Arguments = [string]$Port
[System.Diagnostics.Process]::Start($start) | Out-Null
