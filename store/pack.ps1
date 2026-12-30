# Builds the Microsoft Store package from an already built app. The Store signs it, so it is
# left unsigned here. The identity values come from Partner Center > Product identity.
$ErrorActionPreference = 'Stop'
$id = Get-Content store/identity.json -Raw | ConvertFrom-Json
$version = (Get-Content src-tauri/tauri.conf.json -Raw | ConvertFrom-Json).version
$dir = 'target/msix/package'
New-Item -ItemType Directory -Force "$dir/Assets" | Out-Null
Copy-Item target/release/motownai-desktop.exe $dir
Copy-Item bundle/static "$dir/static" -Recurse
foreach ($f in 'StoreLogo', 'Square44x44Logo', 'Square150x150Logo') { Copy-Item "src-tauri/icons/$f.png" "$dir/Assets" }
$xml = Get-Content store/AppxManifest.xml -Raw
foreach ($k in 'name', 'publisher', 'publisherDisplayName') {
  $xml = $xml.Replace("{$k}", [System.Security.SecurityElement]::Escape($id.$k))
}
$xml.Replace('{version}', $version) | Set-Content "$dir/AppxManifest.xml" -Encoding utf8
$makeappx = Get-ChildItem "${env:ProgramFiles(x86)}\Windows Kits\10\bin\*\x64\makeappx.exe" | Sort-Object FullName | Select-Object -Last 1
& $makeappx.FullName pack /o /d $dir /p "target/msix/Motown.AI_${version}_x64.msix"
if ($LASTEXITCODE) { throw 'makeappx failed' }
