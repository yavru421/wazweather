$projectRoot = $PSScriptRoot
$publishTemp = Join-Path $projectRoot "publish_temp"
$dist = Join-Path $projectRoot "dist"
$buildVersion = (Get-Date).ToUniversalTime().ToString("yyyyMMdd-HHmmss")

Write-Host "Stamping APP_BUILD_VERSION = $buildVersion..."
$workerPath = Join-Path $projectRoot "worker.js"
$swPath = Join-Path $projectRoot "wwwroot\sw.js"
$indexPath = Join-Path $projectRoot "wwwroot\index.html"

(Get-Content $workerPath -Raw) -replace 'const APP_BUILD_VERSION = "[^"]+"', "const APP_BUILD_VERSION = `"$buildVersion`"" | Set-Content $workerPath -NoNewline
(Get-Content $swPath -Raw) -replace 'const APP_BUILD_VERSION = "[^"]+"', "const APP_BUILD_VERSION = `"$buildVersion`"" | Set-Content $swPath -NoNewline
(Get-Content $indexPath -Raw) -replace '<meta name="waz-build" content="[^"]+" />', "<meta name=`"waz-build`" content=`"$buildVersion`" />" | Set-Content $indexPath -NoNewline

if (Test-Path $publishTemp) { Remove-Item -Recurse -Force $publishTemp }
dotnet publish $projectRoot -c Release -o $publishTemp
if (Test-Path $dist) { Remove-Item -Recurse -Force $dist }
New-Item -ItemType Directory -Path $dist | Out-Null
Copy-Item -Recurse "$publishTemp\wwwroot\*" $dist
Write-Host "Build $buildVersion complete."
