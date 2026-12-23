# Packs target\release\moondrive.exe into an unsigned MSIX for the Microsoft Store.
# Needs the Windows SDK (makeappx, makepri). Microsoft signs the package after review.
$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot
$stage = Join-Path $root 'release\store'
$sdk = Get-ChildItem "${env:ProgramFiles(x86)}\Windows Kits\10\bin\10.*\x64\makeappx.exe" -ErrorAction SilentlyContinue |
    Sort-Object { [version]$_.Directory.Parent.Name } | Select-Object -Last 1 -ExpandProperty DirectoryName
if (-not $sdk) { throw 'The Windows SDK is not installed.' }
function Invoke-Tool($exe, $arguments) {
    & (Join-Path $sdk $exe) @arguments | Out-Host
    if ($LASTEXITCODE) { throw "$exe stopped with code $LASTEXITCODE." }
}

if (Test-Path $stage) { Remove-Item $stage -Recurse -Force }
New-Item -ItemType Directory $stage | Out-Null
Copy-Item (Join-Path $root 'src-tauri\target\release\moondrive.exe') $stage
Copy-Item (Join-Path $PSScriptRoot 'Assets') $stage -Recurse

$id = Get-Content (Join-Path $PSScriptRoot 'identity.json') -Raw | ConvertFrom-Json
$version = (Get-Content (Join-Path $root 'src-tauri\tauri.conf.json') -Raw | ConvertFrom-Json).version
$manifest = [IO.File]::ReadAllText((Join-Path $PSScriptRoot 'AppxManifest.xml'))
$values = @{ name = $id.name; publisher = $id.publisher; publisherDisplayName = $id.publisherDisplayName; version = $version }
foreach ($key in $values.Keys) {
    $manifest = $manifest.Replace("{{$key}}", [Security.SecurityElement]::Escape($values[$key]))
}
[IO.File]::WriteAllText((Join-Path $stage 'AppxManifest.xml'), $manifest)

# The resource index lets Windows choose the right logo size.
$config = Join-Path $root 'release\priconfig.xml'
Invoke-Tool 'makepri.exe' @('createconfig', '/cf', $config, '/dq', 'en-US', '/o')
Invoke-Tool 'makepri.exe' @('new', '/pr', $stage, '/cf', $config, '/of', (Join-Path $stage 'resources.pri'), '/o')

$package = Join-Path $root "release\Moondrive_${version}_x64.msix"
Invoke-Tool 'makeappx.exe' @('pack', '/d', $stage, '/p', $package, '/o')
Write-Host "Built $package"
if ($id.name -like 'Placeholder.*') { Write-Warning 'identity.json still has placeholder values; Partner Center will refuse this package.' }
