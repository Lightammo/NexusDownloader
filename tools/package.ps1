param([string]$Version = (git rev-parse --short HEAD))
$ErrorActionPreference = 'Stop'
Set-Location (Join-Path $PSScriptRoot '..')
if ($Version -notmatch '^[a-zA-Z0-9_-]+$') { throw 'Invalid build name' }
$folder = Join-Path $PWD "tmp\package-$Version"
if (Test-Path $folder) { throw 'Choose a new build name. Destination already exists.' }
$app = Join-Path $folder "ModTrace-$Version"
$node = (Get-Command node.exe).Source
if ((node -p "process.arch + '-' + process.versions.node.split('.')[0]") -ne 'x64-24') { throw 'Use x64 Node 24' }
dotnet publish router/desktop/ModTrace.csproj -c Release -r win-x64 --self-contained true -o $app
if ($LASTEXITCODE) { throw 'Publish failed' }
foreach ($file in (git ls-files -- 'router/*.sql' 'router/*.js' 'bridge/*.js' 'extension/*')) {
  if ($file -notmatch '^(router/([^/]+|lib/[^/]+|services/[^/]+)\.(js|sql)|bridge/[^/]+\.js|extension/.+)$') { continue }
  $dest = Join-Path $app $file
  New-Item -ItemType Directory -Force -Path (Split-Path $dest) | Out-Null
  Copy-Item -LiteralPath $file -Destination $dest
}
New-Item -ItemType Directory -Path "$app\runtime","$app\node_modules" | Out-Null
Copy-Item -LiteralPath $node -Destination "$app\runtime\node.exe"
Copy-Item -LiteralPath (Join-Path (Split-Path $node) 'LICENSE') -Destination "$app\runtime\LICENSE"
Copy-Item -LiteralPath node_modules\ws -Destination "$app\node_modules\ws" -Recurse
foreach ($lib in 'vue','pinia','@vue\runtime-core','@vue\runtime-dom','@vue\reactivity','@vue\shared') {
  Copy-Item -LiteralPath "node_modules\$lib\LICENSE" -Destination (Join-Path $app ('LICENSE-' + ($lib -replace '[\\@]','-')))
}
Copy-Item -LiteralPath tools\install-package.ps1 -Destination "$folder\Install.ps1"
Copy-Item -LiteralPath docs\PORTABLE.md -Destination "$folder\README.md"
Add-Type -AssemblyName System.IO.Compression.FileSystem
[IO.Compression.ZipFile]::CreateFromDirectory($folder, "$folder.zip", [IO.Compression.CompressionLevel]::Fastest, $false)
Get-FileHash "$folder.zip"
