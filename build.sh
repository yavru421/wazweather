#!/bin/bash
BUILD_VERSION=$(date -u +"%Y%m%d-%H%M%S")
echo "Stamping APP_BUILD_VERSION = ${BUILD_VERSION}..."
sed -i "s/const APP_BUILD_VERSION = \"[^\"]*\"/const APP_BUILD_VERSION = \"${BUILD_VERSION}\"/g" ./worker.js
sed -i "s/const APP_BUILD_VERSION = \"[^\"]*\"/const APP_BUILD_VERSION = \"${BUILD_VERSION}\"/g" ./wwwroot/sw.js
sed -i "s/<meta name=\"waz-build\" content=\"[^\"]*\" \/>/<meta name=\"waz-build\" content=\"${BUILD_VERSION}\" \/>/g" ./wwwroot/index.html

echo "Installing .NET SDK 10.0..."
./dotnet-install.sh -c 10.0 -InstallDir ./dotnet
chmod -R +x ./dotnet/

echo "Publishing Blazor WebAssembly app..."
./dotnet/dotnet publish WaZWeather.csproj -c Release -o ./publish_temp

echo "Copying published Blazor assets to wwwroot..."
cp -R ./publish_temp/wwwroot/_framework ./wwwroot/
cp ./publish_temp/wwwroot/WaZWeather.styles.css ./wwwroot/ || true
cp ./publish_temp/wwwroot/index.html ./wwwroot/

# Strip strict integrity block from importmap to prevent SRI blocking across Cloudflare compression
sed -i 's/"integrity": {[^}]*}//g' ./wwwroot/index.html || true
cp ./publish_temp/wwwroot/service-worker-assets.js ./wwwroot/ || true

echo "Allowing Wrangler to upload compiled assets..."
sed -i '/wwwroot/d' .gitignore || true

echo "Build complete."
